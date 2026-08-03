// NITDA AckFlow - Core System Configuration
// Runtime endpoint configuration.
//
// The SAS-signed Power Automate URL that used to be hardcoded here was a credential:
// possession alone authorises invoking the flow, and this file is served to every visitor.
// It now reads from window.NITDA_LOCAL, supplied by the git-ignored config.local.js.
//
// ⚠️  THE COMMITTED SIGNATURE IS NOT REVOKED BY THIS CHANGE. It remains valid and readable
// in Git history and inside ECM_DOCS_DEV.zip until it is ROTATED in Power Automate.
//
// With no config.local.js the workspace runs entirely on the local fallback store below,
// which is the safe default.
const _LOCAL = (typeof window !== 'undefined' && window.NITDA_LOCAL) || {};

window.NITDA_CONFIG = {
  // Microsoft Power Automate HTTP trigger endpoints — supplied at deploy time, never committed.
  API_GET: _LOCAL.API_GET || "",
  API_CREATE: _LOCAL.API_CREATE || "",
  API_ACK: _LOCAL.API_ACK || "",

  // Fallback Engine Configuration (Prevents system failure if endpoints are unset)
  fallbackEngine: {
    enabled: true,
    storageKey: "nitda_ackflow_local_db"
  }
};

// Output escaping. This workspace previously had no escaper at all and rendered API-supplied
// task fields straight into innerHTML. Every dynamic value must pass through this.
window.ackEsc = function (v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
};

// Global Storage Controller to synchronize state between Dashboard, Email, and Ack pages
const AckFlowStore = {
  init() {
    if (!localStorage.getItem(window.NITDA_CONFIG.fallbackEngine.storageKey)) {
      const defaultTasks = [
        { id: "NITDA-REG-0481", title: "Request for .gov.ng Domain Clearance — Ministry of Health", status: "Pending", created: new Date(Date.now() - 14400000).toISOString(), device: "" },
        { id: "NITDA-PRJ-2207", title: "IT Project Clearance — National Identity Database Upgrade", status: "Pending", created: new Date(Date.now() - 86400000).toISOString(), device: "" },
        { id: "NITDA-OEM-1190", title: "OEM Certification Renewal — Zinox Technologies Ltd", status: "Acknowledged", created: new Date(Date.now() - 172800000).toISOString(), device: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
      ];
      localStorage.setItem(window.NITDA_CONFIG.fallbackEngine.storageKey, JSON.stringify(defaultTasks));
    }
  },
  getTasks() {
    this.init();
    return JSON.parse(localStorage.getItem(window.NITDA_CONFIG.fallbackEngine.storageKey));
  },
  getTask(id) {
    const tasks = this.getTasks();
    return tasks.find(t => t.id === id);
  },
  saveTask(task) {
    const tasks = this.getTasks();
    tasks.unshift(task);
    localStorage.setItem(window.NITDA_CONFIG.fallbackEngine.storageKey, JSON.stringify(tasks));
  },
  acknowledgeTask(id, device) {
    const tasks = this.getTasks();
    const index = tasks.findIndex(t => t.id === id);
    if (index !== -1) {
      tasks[index].status = "Acknowledged";
      tasks[index].device = device;
      tasks[index].acknowledgedAt = new Date().toISOString();
      localStorage.setItem(window.NITDA_CONFIG.fallbackEngine.storageKey, JSON.stringify(tasks));
      return true;
    }
    return false;
  }
};