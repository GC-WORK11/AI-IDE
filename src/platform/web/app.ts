export enum BundleType {
  Web = "web",
}

export async function getVersion(): Promise<string> {
  try {
    const value = await fetch("/web/bootstrap", { cache: "no-store" }).then((r) => r.json());
    return typeof value.version === "string" ? value.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function getBundleType(): Promise<BundleType> {
  return BundleType.Web;
}
