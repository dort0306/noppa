export const networkFetch:typeof fetch
export function networkScope(url:URL):'loopback'|'private'|'internet'
export function windowsProxy(origin:string):Promise<string|null>
export function createWindowsFetch(resolve?:(origin:string)=>Promise<string|null>):typeof fetch
