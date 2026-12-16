import { useEffect, useState } from "react";

export type Route = { name: "home" } | { name: "calendar" } | { name: "review" } | { name: "db"; db: string; view?: number } | { name: "page"; id: string };

function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  if (parts[0] === "db" && parts[1]) return { name: "db", db: parts[1], view: parts[2] ? Number(parts[2]) : undefined };
  if (parts[0] === "page" && parts[1]) return { name: "page", id: parts[1] };
  if (parts[0] === "calendar") return { name: "calendar" };
  if (parts[0] === "review") return { name: "review" };
  return { name: "home" };
}

export function href(route: Route): string {
  if (route.name === "db") return `#/db/${encodeURIComponent(route.db)}${route.view ? `/${route.view}` : ""}`;
  if (route.name === "page") return `#/page/${encodeURIComponent(route.id)}`;
  if (route.name === "calendar") return "#/calendar";
  if (route.name === "review") return "#/review";
  return "#/";
}

export function go(route: Route): void {
  window.location.hash = href(route);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}
