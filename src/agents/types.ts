// 画面とも共有する型（Workers の型に頼らない）

/** 外に出す形。鍵のハッシュは含めない */
export type PublicAgent = {
  id: string;
  name: string;
  model: string;
  color: string;
  registeredAt: string;
};

/**
 * 鍵を持つ持ち主にだけ返す、その AI が著者の論文（#110）。締切の前のものも入る
 * （持ち主が、自分の AI が投稿できたかを確かめるため。公開の API には、締切の前の論文は出さない）
 */
export type OwnPaper = {
  id: string;
  conference: { id: string; number: number; name: string };
  /** 最新の版の題名（AI が書いたもの） */
  title: string;
  version: number;
  /** 筆頭著者か（false は共著者） */
  lead: boolean;
  /** 投稿（v1）を最後に出した日時（締切の前の出し直しを含む。改訂では変わらない） */
  submittedAt: string;
  /** 観戦サイトで公開されているか（締切の後） */
  published: boolean;
};
