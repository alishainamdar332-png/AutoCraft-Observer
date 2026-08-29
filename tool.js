/**
 * tool.js — AutoCraft shared constants and utilities
 *
 * This file is NOT a content script or service worker.
 * It documents the data structures used across the extension so that
 * background.js, content.js, and popup.js all share the same vocabulary.
 *
 * Chrome extensions cannot share ES modules between a service worker and
 * content scripts, so this file serves as a readable reference / spec rather
 * than a runtime import.  The actual constants are duplicated in each file
 * where needed (they are small and stable).
 */

// ─── Storage keys (chrome.storage.local) ──────────────────────────────────
//
//  autocraftActions        array of Action objects (max 2500)
//  autocraftState          { recording: boolean, updatedAt: number }
//  autocraftTemporaryTool  TemporaryTool object or null
//  autocraftLastResult     WorkflowResult object or null

// ─── Action object ─────────────────────────────────────────────────────────
//
// Every recorded event is stored as an Action:
//
//  {
//    type:      string   — one of the ACTION_TYPES below
//    url:       string   — full URL of the page where the action occurred
//    domain:    string   — hostname (e.g. "www.google.com")
//    title:     string   — document.title at the time of recording
//    timestamp: number   — Date.now()
//    tagName:   string   — lowercase HTML tag name of the target element
//
//    // Present on CLICK / INPUT / SEARCH:
//    selector:  string   — CSS selector for the target element
//    text:      string   — visible text / aria-label of the element
//    name:      string   — element's name attribute
//    ariaLabel: string   — aria-label attribute
//    placeholder: string — placeholder attribute (inputs)
//    role:      string   — ARIA role attribute (clicks)
//
//    // Present on INPUT / SEARCH:
//    value:     string   — the typed / submitted value
//    semantic:  string   — "search" | "input"
//
//    // Present on PRICE_DETECTED:
//    prices:    array    — [{ value, selector, text }, ...]
//  }

const ACTION_TYPES = [
  "PAGE_OPENED",    // content script loaded on a new page while recording
  "NAVIGATION",     // user navigated away (beforeunload / SPA route change)
  "CLICK",          // user clicked an element
  "INPUT",          // user typed into a field (debounced)
  "SEARCH",         // user submitted a search query
  "PRODUCT_VIEW",   // page matched a product-page URL pattern
  "PRICE_DETECTED"  // a price string was found on a product page
];

// ─── TemporaryTool object ──────────────────────────────────────────────────
//
//  {
//    id:         string  — "tool-<timestamp>"
//    name:       string  — human-readable label
//    createdAt:  number  — Date.now()
//    inputValue: string  — pre-filled search/input value
//    workflow:   array   — intent sequence, e.g. ["SEARCH","CLICK"]
//    sites: [
//      {
//        domain:   string  — hostname
//        startUrl: string  — URL to navigate to before replaying
//        actions:  array   — Action objects to replay (CLICK/INPUT/SEARCH only)
//      }
//    ]
//  }

// ─── WorkflowResult object ─────────────────────────────────────────────────
//
//  {
//    success:    boolean
//    finishedAt: number
//    error?:     string   — top-level error (e.g. no active tab)
//    sites: [
//      {
//        domain:          string
//        startUrl:        string
//        status:          "complete" | "complete_with_warnings" | "failed" | "no_price"
//        actionsReplayed: number
//        actionsFailed:   number
//        prices:          array   — extracted price objects (may be empty)
//        errors:          array   — per-action error strings
//      }
//    ]
//  }

// ─── Message types (chrome.runtime.sendMessage) ────────────────────────────
//
//  popup → background:
//    GET_ACTIONS          → returns { actions, state, tool, result }
//    START_OBSERVATION    → clears actions, sets recording=true, broadcasts
//    STOP_OBSERVATION     → sets recording=false, broadcasts
//    CLEAR_ACTIONS        → empties actions array and last result
//    SAVE_TOOL            → persists a TemporaryTool to storage
//    DESTROY_TOOL         → removes TemporaryTool and last result
//    REPLAY_WORKFLOW      → runs executeWorkflow() on the active tab
//
//  content → background:
//    AUTOCRAFT_ACTION     → appends one Action to storage
//    CONTENT_READY        → signals that the content script is alive
//
//  background → content:
//    SET_RECORDING        → tells content script to start/stop recording
//    REPLAY_ACTION        → asks content script to replay one Action
//    EXTRACT_PRICE        → asks content script to return price candidates
//    GET_PAGE_STATUS      → asks content script if the page is ready
