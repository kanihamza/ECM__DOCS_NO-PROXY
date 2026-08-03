/* NITDA AckFlow — runtime configuration template.
   Copy to newack/config.local.js (git-ignored) and fill in ROTATED endpoint URLs.

   A SAS-signed Power Automate URL is a bearer credential. The signature previously
   hardcoded in config.js is still valid in Git history and in ECM_DOCS_DEV.zip until it
   is ROTATED in Power Automate — removing it from the tree revokes nothing.

   With no config.local.js the workspace runs on its local fallback store. */
window.NITDA_LOCAL = {
  API_GET: '',
  API_CREATE: '',
  API_ACK: ''
};
