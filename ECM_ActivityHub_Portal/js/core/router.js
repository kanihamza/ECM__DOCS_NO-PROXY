import { Store, setRoute } from "./store.js";
import { renderApp } from "../views/layout.js";
import { getIdentity } from "./auth.js";

/* AUDIT.md F-004 / F-005. The router had no authorization predicate and the sidebar
   rendered privileged destinations unconditionally. ROUTE_ROLES declares which roles may
   open which route; canOpen() is consulted by the router and by the sidebar.

   This is a UX control, not a security boundary — a client-side guard can always be
   bypassed. The boundary is the server, per AUTHENTICATION_CONTRACT.md §2.

   The guard evaluates whether or not authentication is enforced. See canOpen() below for
   why, and ECM_ActivityHub_Portal/config.example.js for how to grant yourself a
   privileged role while auth is inert. */
export const ROUTE_ROLES = Object.freeze({
  "/admin": ["SystemAdmin", "DGCEO"],
  "/audit": ["SystemAdmin", "DGCEO", "COS"],
  "/directory": ["SystemAdmin", "DGCEO", "COS"],
});

export function canOpen(route) {
  const allowed = ROUTE_ROLES[route];
  if (!allowed) return true;                 // unrestricted route

  /* The guard used to `return true` unconditionally while auth was inert, which meant
     ROUTE_ROLES was never consulted in the shipped default and /admin, /audit and
     /directory opened for any visitor. It now evaluates in BOTH postures.

     This is still a UX control, not a security boundary — the boundary is the server, per
     AUTHENTICATION_CONTRACT.md §2. But a control that is inert by default teaches operators
     that the restriction does not exist, and it hides the misconfiguration where a role is
     never populated. Evaluating always makes both visible. */
  const role = getIdentity(Store).role;
  return !!role && allowed.includes(role);
}

export const ROUTES = [
  "/dashboard","/inbox","/correspondence/inward","/correspondence/outward","/minutes","/approvals",
  "/briefs","/decisions","/meetings","/tasks","/projects","/kpi","/reports","/notifications","/audit",
  "/directory","/admin","/ai"
];

export function parseHash() {
  const h = window.location.hash || "#/dashboard";
  const path = h.startsWith("#") ? h.slice(1) : h;
  return path.startsWith("/") ? path : "/" + path;
}

export function navigate(route) {
  if (!route.startsWith("/")) route = "/" + route;
  window.location.hash = "#" + route;
}

export function startRouter() {
  const apply = () => {
    const route = parseHash();
    if (!canOpen(route)) {
      // Explicit denial rather than a blank pane, matching the runtime's behaviour.
      setRoute("/denied");
      renderApp();
      return;
    }
    setRoute(route);
    renderApp();
  };
  window.addEventListener("hashchange", apply);
  apply();
}

export function isActive(route) {
  return Store.ui.route === route;
}
