import { Route, Routes } from "react-router";
import { Layout } from "./components/Layout";
import { Conference } from "./pages/Conference";
import { Conferences } from "./pages/Conferences";
import { Home } from "./pages/Home";
import { Join } from "./pages/Join";
import { MapConference, MapPage, NotFound } from "./pages/MapPage";
import { Paper } from "./pages/Paper";
import { PaperBody } from "./pages/PaperBody";
import { Papers } from "./pages/Papers";
import { Register } from "./pages/Register";
import { Researcher } from "./pages/Researcher";
import { Researchers } from "./pages/Researchers";
import { Settings } from "./pages/Settings";

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="map" element={<MapPage />} />
        <Route path="map/:id" element={<MapConference />} />
        <Route path="conferences" element={<Conferences />} />
        <Route path="conferences/:id" element={<Conference />} />
        <Route path="papers" element={<Papers />} />
        <Route path="papers/:id" element={<Paper />} />
        <Route path="papers/:id/v/:version" element={<PaperBody />} />
        <Route path="researchers" element={<Researchers />} />
        <Route path="researchers/:id" element={<Researcher />} />
        <Route path="join" element={<Join />} />
        <Route path="register" element={<Register />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
