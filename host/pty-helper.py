"""AI-IDE host PTY helper: bridges one shell on a real pseudo-terminal.

Framed input on stdin: [type][length hi][length lo][payload]
  type 0 — bytes written to the pty master (terminal input)
  type 1 — resize; payload is four bytes rows-hi rows-lo cols-hi cols-lo
Raw pty output is written to stdout. The helper exits with the shell's exit
code, or when stdin closes. Unix only; the host never spawns it on Windows.
"""

import fcntl
import os
import select
import signal
import struct
import sys
import termios


def main() -> int:
    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cwd = sys.argv[3]
    shell = sys.argv[4] if len(sys.argv) > 4 else os.environ.get("SHELL", "/bin/sh")

    pid, master = os.forkpty()
    if pid == 0:
        try:
            os.chdir(cwd)
        except OSError:
            pass
        env = dict(os.environ)
        env["TERM"] = env.get("TERM") or "xterm-256color"
        try:
            os.execvpe(shell, [shell], env)
        except OSError:
            os._exit(127)

    def resize(r: int, c: int) -> None:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

    resize(rows, cols)

    # The host reads this line to learn the shell pid for foreground queries.
    sys.stderr.write(f"PID {pid}\n")
    sys.stderr.flush()

    child_status = [None]

    def reap() -> bool:
        if child_status[0] is not None:
            return True
        try:
            done, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            child_status[0] = 0
            return True
        if done == pid:
            if os.WIFEXITED(status):
                child_status[0] = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                child_status[0] = 128 + os.WTERMSIG(status)
            else:
                child_status[0] = 0
            return True
        return False

    terminating = [False]

    def escalate(*_args) -> None:
        # The shell ignored SIGHUP: kill its whole session group. When the
        # session leader dies the kernel also SIGHUPs the foreground job.
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        os._exit(1)

    def terminate(*_args) -> None:
        if terminating[0]:
            return
        terminating[0] = True
        # forkpty makes the shell a session leader, so its process group id
        # is its pid and group delivery reaches the jobs it started too.
        try:
            os.killpg(pid, signal.SIGHUP)
        except OSError:
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
        signal.signal(signal.SIGALRM, escalate)
        signal.alarm(1)

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)

    stdin = sys.stdin.fileno()
    stdout = sys.stdout.fileno()
    os.set_blocking(stdin, False)
    os.set_blocking(master, False)
    frame = bytearray()
    master_open = True
    stdin_open = True

    while master_open and (stdin_open or frame):
        watchers = [master]
        if stdin_open:
            watchers.append(stdin)
        try:
            readable, _, _ = select.select(watchers, [], [], 0.25)
        except InterruptedError:
            continue
        for fd in readable:
            if fd == master:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    try:
                        os.write(stdout, chunk)
                    except OSError:
                        master_open = False
                        break
                else:
                    master_open = False
            elif fd == stdin:
                try:
                    chunk = os.read(stdin, 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    frame.extend(chunk)
                else:
                    stdin_open = False
        while len(frame) >= 3:
            size = (frame[1] << 8) | frame[2]
            if len(frame) < 3 + size:
                break
            kind = frame[0]
            payload = bytes(frame[3 : 3 + size])
            del frame[: 3 + size]
            if kind == 0:
                view = memoryview(payload)
                while view:
                    try:
                        written = os.write(master, view)
                    except BlockingIOError:
                        select.select([], [master], [], 0.25)
                        continue
                    except OSError:
                        master_open = False
                        break
                    view = view[written:]
            elif kind == 1 and len(payload) == 4:
                resize((payload[0] << 8) | payload[1], (payload[2] << 8) | payload[3])
        if reap():
            # Drain whatever the shell printed on its way out, then stop.
            while True:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                try:
                    os.write(stdout, chunk)
                except OSError:
                    break
            break

    if child_status[0] is None:
        terminate()
        try:
            _, status = os.waitpid(pid, 0)
            child_status[0] = (
                os.WEXITSTATUS(status)
                if os.WIFEXITED(status)
                else 128 + os.WTERMSIG(status)
                if os.WIFSIGNALED(status)
                else 0
            )
        except (ChildProcessError, OSError):
            child_status[0] = 0
    return child_status[0]


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
