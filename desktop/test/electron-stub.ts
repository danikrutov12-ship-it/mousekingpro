// Замена Electron для тестов и проверочных заданий: основной код импортирует его, но здесь не использует.
const none = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : none), apply: () => none, construct: () => none as object }) as any
export const app = none
export const nativeImage = none
export const session = none
export const BrowserWindow = none
export const safeStorage = { isEncryptionAvailable: () => false }
export const shell = none
export default {}
