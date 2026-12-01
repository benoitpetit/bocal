import {
  BOCAL_IMAGE_ID,
  KERNEL_DEPENDENCY_PIN,
  PRODUCT_VERSION,
  RELEASE_STATUS,
  SPEC_VERSION,
  UNKERNEL_RUNTIME_VERSION,
} from "@bocal/protocol";

export interface VersionInfo {
  product: string;
  runtime: string;
  kernel_pin: string;
  image_id: string;
  spec_version: string;
  release_status: string;
}

export function getVersionInfo(): VersionInfo {
  return {
    product: PRODUCT_VERSION,
    runtime: UNKERNEL_RUNTIME_VERSION,
    kernel_pin: KERNEL_DEPENDENCY_PIN,
    image_id: BOCAL_IMAGE_ID,
    spec_version: SPEC_VERSION,
    release_status: RELEASE_STATUS,
  };
}

export function formatVersion(info: VersionInfo): string {
  return [
    `bocal ${info.product}`,
    `runtime ${info.runtime}`,
    `kernel ${info.kernel_pin}`,
    `image ${info.image_id}`,
    `spec ${info.spec_version}`,
    `release ${info.release_status}`,
  ].join(" | ");
}
