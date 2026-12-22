import { version as appVersion } from "../../../package.json";

export enum BundleType {
  Web = "web",
}

export async function getVersion(): Promise<string> {
  return appVersion;
}

export async function getBundleType(): Promise<BundleType> {
  return BundleType.Web;
}
