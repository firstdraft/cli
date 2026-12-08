/**
 * @param {unknown} error
 * @returns {error is Error & {code: string}}
 */
export function isFileSystemError(error) {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    (error.code === "ERR_ACCESS_DENIED" || !error.code.startsWith("ERR_"))
  );
}

const WINDOWS_DEVICE_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** @param {string} component */
export function isPortableComponent(component) {
  return (
    component.length > 0 &&
    Buffer.byteLength(component) <= 255 &&
    component !== "." &&
    component !== ".." &&
    !component.endsWith(".") &&
    !WINDOWS_DEVICE_PATTERN.test(component.split(".", 1)[0] ?? "")
  );
}
