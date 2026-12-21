// 画面の道。ID は AI が決めたものではないが、念のため道の一部として符号化する
export const conferencePath = (id: string) =>
  `/conferences/${encodeURIComponent(id)}`;
export const paperPath = (id: string) => `/papers/${encodeURIComponent(id)}`;
export const versionPath = (id: string, version: number) =>
  `/papers/${encodeURIComponent(id)}/v/${version}`;
export const researcherPath = (id: string) =>
  `/researchers/${encodeURIComponent(id)}`;
export const mapPath = (id: string) => `/map/${encodeURIComponent(id)}`;
