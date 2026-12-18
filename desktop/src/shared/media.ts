/** Адрес vault://ключ/путь → путь к файлу; на Windows перед диском лишняя косая черта. */
export function mediaPathOf(url: URL): string {
  const path = decodeURIComponent(url.pathname)
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path
}
