import {
  BOCAL_IMAGE_ID,
  KERNEL_DEPENDENCY_PIN,
  PRODUCT_VERSION,
  RELEASE_STATUS,
  SPEC_VERSION,
  UNKERNEL_RUNTIME_VERSION,
} from "@bocal/protocol";
import { describe, expect, it } from "vitest";
import { formatVersion, getVersionInfo } from "../src/version.js";

describe("bocal version", () => {
  it("derives every field from the single protocol source of truth", () => {
    expect(getVersionInfo()).toEqual({
      product: PRODUCT_VERSION,
      runtime: UNKERNEL_RUNTIME_VERSION,
      kernel_pin: KERNEL_DEPENDENCY_PIN,
      image_id: BOCAL_IMAGE_ID,
      spec_version: SPEC_VERSION,
      release_status: RELEASE_STATUS,
    });
  });

  it("renders a readable single-line summary", () => {
    const line = formatVersion(getVersionInfo());
    expect(line).toContain(PRODUCT_VERSION);
    expect(line).toContain(BOCAL_IMAGE_ID);
    expect(line).toContain(RELEASE_STATUS);
  });
});
