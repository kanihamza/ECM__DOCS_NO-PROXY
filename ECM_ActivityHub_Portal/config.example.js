/**
 * ECM Activity Hub Portal — runtime configuration example.
 *
 * HOW TO USE
 * ----------
 * 1. Copy this file to  ECM_ActivityHub_Portal/config.local.js
 * 2. Replace the placeholder URL with your API gateway / Power Automate endpoint.
 * 3. config.local.js is git-ignored — never commit real credentials.
 * 4. index.html already loads  ./config.local.js  via:
 *      <script src="./config.local.js" onerror="void 0"></script>
 *
 * ⚠️  NOTE on powerAutomateClient.js
 * powerAutomateClient.js contains NO hardcoded secrets — it is a generic fetch
 * wrapper.  All URL configuration flows through this file and js/core/config.js.
 * If DGO_CONFIG.API_URL is set here it takes precedence over the compiled default
 * in js/core/config.js.
 */

window.DGO_CONFIG = {
  /**
   * Primary backend URL.  Can be a Power Automate HTTP trigger (with a freshly
   * regenerated SAS signature), a Cloudflare Worker proxy, an Azure API Management
   * gateway, or any other endpoint that speaks the DGO envelope protocol.
   */
  API_URL: "https://YOUR_API_GATEWAY_OR_FLOW_URL_HERE",

  /**
   * LOCAL DEVELOPMENT IDENTITY — ignored once authentication is enforced.
   *
   * While DGO_CONFIG.auth.enabled is false there is no sign-in and no token, so
   * js/core/store.js seeds Store.auth.user from this object. Once auth is enforced,
   * js/core/auth.js resolves identity from validated token claims and every field here
   * is discarded — this is a development convenience, never an authorization input.
   *
   * WHY YOU MAY NEED IT
   * The client-side route guard in js/core/router.js (canOpen / ROUTE_ROLES) evaluates
   * whether or not auth is enforced. The default role below is "Officer", which is NOT
   * in any ROUTE_ROLES entry, so these three routes are hidden and refused by default:
   *
   *     /admin      requires  SystemAdmin | DGCEO
   *     /audit      requires  SystemAdmin | DGCEO | COS
   *     /directory  requires  SystemAdmin | DGCEO | COS
   *
   * To work on those screens locally, set `role` to one of the values listed above, or use
   * the in-app role switch (js/controllers/actions.js, action "role.switch"), which toggles
   * DGCEO ↔ COS while auth is inert. Either changes only what the client renders; neither
   * grants anything server-side — the boundary is the server, per
   * AUTHENTICATION_CONTRACT.md §2.
   *
   * Recognised role strings for this portal are those in ROUTE_ROLES (js/core/router.js).
   * NOTE: they are a DIFFERENT vocabulary from the root platform's RoleRouteAccess in
   * ../config/rbac.config.js (systemAdmin | userAdmin | executive | director | operator |
   * viewer). The two role models are not interchangeable; do not copy values between them.
   */
  devIdentity: {
    email: "operator@localhost",
    name:  "Development Operator",
    role:  "Officer"          // ← "SystemAdmin" to reach /admin, /audit and /directory
  },
};
