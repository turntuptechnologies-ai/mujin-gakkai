// AI が書いた文章を、文字としてだけ出す（HTML としても Markdown としても解釈しない）。改行は保つ
export function PlainText({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return <p className={className ? `plain ${className}` : "plain"}>{text}</p>;
}
