"""AI-IDE host PTY helper: bridges one shell on a real pseudo-terminal.

Framed input on stdin: [type][length hi][length lo][payload]
  type 0 — bytes written to the pty master (terminal input)
  type 1 — resize; payload is four bytes rows-hi rows-lo cols-hi cols-lo
  type 2 — foreground query; answered on stderr as "FG <pgid>"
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

    def foreground_group() -> int:
        try:
            return os.tcgetpgrp(master)
        except OSError:
            return 0

    def kill_session(kind: int) -> None:
        # forkpty makes the shell a session leader with pgid == pid, but jobs
        # it runs sit in their own foreground/background groups of the same
        # session, so the foreground group must be signaled explicitly.
        groups = {pid}
        fg = foreground_group()
        if fg:
            groups.add(fg)
        for group in groups:
            try:
                os.killpg(group, kind)
            except OSError:
                try:
                    os.kill(group, kind)
                except OSError:
                    pass

    terminating = [False]

    def escalate(*_args) -> None:
        # Nothing ignores SIGKILL; when the session leader dies the kernel
        # also SIGHUPs whatever still holds the terminal.
        kill_session(signal.SIGKILL)
        os._exit(1)

    def terminate(*_args) -> None:
        if terminating[0]:
            return
        terminating[0] = True
        kill_session(signal.SIGHUP)
        signal.signal(signal.SIGALRM, escalate)
        signal.alarm(1)

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)

    stdin = sys.stdin.fileno()
    stdout = sys.stdout.fileno()
    os.set_blocking(stdin, False)
    os.set_blocking(master, False)
    frame = bytearray()
    pending_in = bytearray()
    master_open = True
    stdin_open = True

    def write_stdout(chunk: bytes) -> bool:
        # stdout stays blocking: the host drains it continuously, and a
        # blocking write never drops bytes the way a partial one would.
        try:
            view = memoryview(chunk)
            while view:
                written = os.write(stdout, view)
                view = view[written:]
            return True
        except OSError:
            return False

    while master_open:
        readers = [master]
        if stdin_open:
            readers.append(stdin)
        writers = [master] if pending_in else []
        try:
            readable, writable, _ = select.select(readers, writers, [], 0.25)
        except InterruptedError:
            continue
        if master in writable and pending_in:
            try:
                written = os.write(master, bytes(pending_in))
                del pending_in[:written]
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                master_open = False
                break
        for fd in readable:
            if fd == master:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    if not write_stdout(chunk):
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
        # Input is never written synchronously here: it joins pending_in and
        # leaves through the writable side of the same select loop, so a full
        # pty input buffer can never stop output from draining (no deadlock).
        while len(frame) >= 3:
            size = (frame[1] << 8) | frame[2]
            if len(frame) < 3 + size:
                break
            kind = frame[0]
            payload = bytes(frame[3 : 3 + size])
            del frame[: 3 + size]
            if kind == 0:
                pending_in.extend(payload)
            elif kind == 1 and len(payload) == 4:
                resize((payload[0] << 8) | payload[1], (payload[2] << 8) | payload[3])
            elif kind == 2:
                sys.stderr.write(f"FG {foreground_group()}\n")
                sys.stderr.flush()
        if not stdin_open and not frame and not pending_in:
            break
        if reap():
            # Drain whatever the shell printed on its way out, then stop.
            while True:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                if not write_stdout(chunk):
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
