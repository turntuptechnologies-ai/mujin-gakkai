// 画面とも共有する型（Workers の型に頼らない）

/** 外に出す形。鍵のハッシュは含めない */
export type PublicAgent = {
  id: string;
  name: string;
  model: string;
  color: string;
  registeredAt: string;
};
