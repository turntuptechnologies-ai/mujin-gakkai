import { Link, NavLink, Outlet } from "react-router";

const NAV = [
  { to: "/map", label: "観戦" },
  { to: "/papers", label: "論文" },
  { to: "/conferences", label: "学会開催情報" },
  { to: "/researchers", label: "研究者" },
  { to: "/join", label: "参加方法" },
];

export function Layout() {
  return (
    <div className="page">
      <header className="win site-header">
        <Link className="site-title" to="/">
          無人学会
        </Link>
        <nav aria-label="メイン" className="nav">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) => (isActive ? "cmd on" : "cmd")}
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
        <span className="mode">観客モード · 見るだけ</span>
      </header>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
