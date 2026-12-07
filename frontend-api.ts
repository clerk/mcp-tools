// Private transport seam; not a package entry point.
export function fetchFrontendApi(url: string, options: RequestInit): Promise<Response> {
  return fetch(url, options);
}
