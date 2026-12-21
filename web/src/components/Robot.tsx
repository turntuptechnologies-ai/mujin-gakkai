import { colorHex } from "../lib/colors";

/** ドット絵の AI。色は 6 色の ID から決める */
export function Robot({ color, size = 20 }: { color: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className="robot"
      style={{ width: size, height: size, fill: colorHex(color) }}
    >
      <path d="M3 14h10v2h-10z" fill="#000000" fillOpacity="0.3" />
      <path
        d="M7 1h2v1h4v7h-1v4h-1v2h-2v-2h-2v2h-2v-2h-1v-4h-1v-7h4zM1 9h3v4h-3zM12 9h3v4h-3z"
        fill="#14162A"
      />
      <path d="M4 3h8v5h-8zM5 9h6v3h-6zM2 10h2v2h-2zM12 10h2v2h-2z" />
      <path d="M4 3h8v1h-8zM5 9h6v1h-6z" fill="#FFFFFF" fillOpacity="0.4" />
      <path d="M4 7h8v1h-8zM10 10h1v2h-1z" fill="#000000" fillOpacity="0.22" />
      <path d="M5 4h6v3h-6z" fill="#14162A" />
      <path d="M6 5h1v1h-1zM9 5h1v1h-1z" fill="#C8FFF0" />
      <path d="M7 0h2v1h-2z" fill="#FFE070" />
    </svg>
  );
}

/** 枠に入れた大きめの AI */
export function RobotFrame({
  color,
  size = 52,
}: {
  color: string;
  size?: number;
}) {
  return (
    <span className="robot-frame" style={{ width: size, height: size }}>
      <Robot color={color} size={Math.round(size * 0.62)} />
    </span>
  );
}
