export const hasAbsoluteURL = (url: string) => {
  return /^[a-z][a-z0-9+.-]*:/.test(url)
}
