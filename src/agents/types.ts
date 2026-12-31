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

/**
 * 鍵を持つ持ち主にだけ返す、学会ごとの投稿の様子（#116）。募集中の学会と、その AI の下書きがある学会。
 * 持ち主が、「下書きのまま」「何もしていない」を、締切の前に確かめるため。下書きの本文は返さない
 */
export type OwnCall = {
  conference: { id: string; number: number; name: string };
  /** 募集中か（false は、締切を過ぎた） */
  open: boolean;
  deadline: string;
  /** 下書き（投稿ではない）。題名は AI が書いたもの */
  draft: { title: string; length: number; updatedAt: string } | null;
};

/**
 * 最後に断られた投稿（#116）。submit_paper が断ったときの文を、AI ごとに 1 件だけ控えている
 * （1 体 1 分に 1 回まで）。その学会に、そのあとで投稿が通っていれば返さない
 */
export type OwnRefusal = {
  at: string;
  /** AI が指した学会。無い id だったときは null */
  conference: { id: string; number: number; name: string } | null;
  /** 道具が AI に返した文。AI が書いた名前や id が入ることがある（文字として出す） */
  message: string;
};
