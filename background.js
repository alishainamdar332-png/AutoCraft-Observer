"use strict";

const ACTIONS_KEY = "autocraftActions";
const STATE_KEY   = "autocraftState";
const TOOL_KEY    = "autocraftTemporaryTool";
const RESULT_KEY  = "autocraftLastResult";

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get([ACTIONS_KEY, STATE_KEY], result => {
    if (chrome.runtime.lastError) return;
    const defaults = {};
    if (!Array.isArray(result[ACTIONS_KEY])) defaults[ACTIONS_KEY] = [];
    if (!result[STATE_KEY]) defaults[STATE_KEY] = { recording: false };
    if (Object.keys(defaults).length) chrome.storage.local.set(defaults);
  });
});

function reply(sendResponse, payload) {
  try { sendResponse(payload); } catch (_) {}
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sendTabMessage(tabId, message, timeout) {
  var t = (timeout === undefined) ? 10000 : timeout;
  return new Promise(function(resolve) {
    if (!Number.isInteger(tabId)) return resolve({ success: false, error: "No tab" });
    var settled = false;
    var timer;
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }
    timer = setTimeout(function() {
      finish({ success: false, error: "Content script did not respond in time (page may be loading or blocked)" });
    }, t);
    try {
      chrome.tabs.sendMessage(tabId, message, function(response) {
        var err = chrome.runtime.lastError;
        finish(err ? { success: false, error: err.message } : (response || { success: true }));
      });
    } catch (e) {
      finish({ success: false, error: e.message });
    }
  });
}

function injectContentScript(tabId) {
  return new Promise(function(resolve) {
    chrome.scripting.executeScript(
      { target: { tabId: tabId }, files: ["content.js"] },
      function() {
        var err = chrome.runtime.lastError;
        resolve(err ? { success: false, error: err.message } : { success: true });
      }
    );
  });
}

function waitForContentScript(tabId, attempts, interval) {
  var maxAttempts = (attempts === undefined) ? 20 : attempts;
  var ms = (interval === undefined) ? 400 : interval;
  return new Promise(function(resolve) {
    var count = 0;
    function check() {
      sendTabMessage(tabId, { type: "GET_PAGE_STATUS" }, 1500).then(function(res) {
        if (res && res.success) return resolve({ success: true, url: res.url });
        count++;
        if (count >= maxAttempts) return resolve({ success: false, error: "Page did not become ready" });
        setTimeout(check, ms);
      });
    }
    check();
  });
}

function navigateAndWait(tabId, url, timeout) {
  var t = (timeout === undefined) ? 20000 : timeout;
  return new Promise(function(resolve) {
    var finished = false;
    var timer;

    function finish(result) {
      if (finished) return;
      finished = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(result);
    }

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        delay(600).then(function() {
          waitForContentScript(tabId, 25, 400).then(function(ready) {
            if (ready.success) finish({ success: true, url: url });
            else injectContentScript(tabId).then(function() {
              delay(400).then(function() {
                waitForContentScript(tabId, 10, 400).then(function(r2) {
                  finish(r2.success ? { success: true, url: url } : { success: false, error: "Content script unavailable after injection" });
                });
              });
            });
          });
        });
      }
    }

    timer = setTimeout(function() {
      finish({ success: false, error: "Timed out waiting for page to load: " + url });
    }, t);

    chrome.tabs.onUpdated.addListener(onUpdated);

    chrome.tabs.get(tabId, function(currentTab) {
      if (chrome.runtime.lastError) {
        return finish({ success: false, error: chrome.runtime.lastError.message });
      }
      if (currentTab && currentTab.url === url) {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        waitForContentScript(tabId, 15, 400).then(function(ready) {
          if (ready.success) return resolve({ success: true, url: url });
          injectContentScript(tabId).then(function() {
            delay(400).then(function() {
              resolve({ success: true, url: url });
            });
          });
        });
        return;
      }
      chrome.tabs.update(tabId, { url: url }, function(updatedTab) {
        var err = chrome.runtime.lastError;
        if (err) finish({ success: false, error: err.message });
        else if (!updatedTab) finish({ success: false, error: "Tab could not be updated" });
      });
    });
  });
}

function broadcastRecording(recording) {
  var flag = recording ? "1" : "0";
  chrome.tabs.query({}, function(tabs) {
    if (chrome.runtime.lastError) return;
    (tabs || []).forEach(function(tab) {
      if (tab.id === undefined) return;

      // 1. Set a sessionStorage flag that the content script can read
      //    SYNCHRONOUSLY on next page load — eliminating the async race.
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function(f) {
          try { sessionStorage.setItem("__ac_rec", f); } catch (_) {}
        },
        args: [flag],
        world: "MAIN"
      }, function() { void chrome.runtime.lastError; });

      // 2. Also send the runtime message for live (already-loaded) pages.
      sendTabMessage(tab.id, { type: "SET_RECORDING", recording: recording }, 3000).then(
        function() {}, function() {}
      );
    });
  });
}

function setRecording(recording, clearActions, sendResponse) {
  var nextState = { recording: Boolean(recording), updatedAt: Date.now() };
  var values = {};
  values[STATE_KEY] = nextState;
  if (clearActions) values[ACTIONS_KEY] = [];
  chrome.storage.local.set(values, function() {
    if (chrome.runtime.lastError) {
      return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
    }
    broadcastRecording(Boolean(recording));
    reply(sendResponse, { success: true, recording: Boolean(recording) });
  });
}

function saveAction(action, sendResponse) {
  if (!action || typeof action !== "object" || !action.type) {
    return reply(sendResponse, { success: false, error: "Invalid action" });
  }
  chrome.storage.local.get(ACTIONS_KEY, function(result) {
    if (chrome.runtime.lastError) {
      return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
    }
    var actions = Array.isArray(result[ACTIONS_KEY]) ? result[ACTIONS_KEY] : [];

    // Dedup INPUT and SEARCH: if the last action of the same type+selector+value
    // for this domain was recorded within the last 3 seconds, skip this one.
    // This prevents duplicates when multiple capture paths fire simultaneously
    // (e.g. keydown Enter + beforeunload both flushing the same value).
    if (action.type === "INPUT" || action.type === "SEARCH") {
      var now = Date.now();
      for (var i = actions.length - 1; i >= 0 && i >= actions.length - 10; i--) {
        var prev = actions[i];
        if (prev.type === action.type &&
            prev.selector === action.selector &&
            prev.value === action.value &&
            prev.domain === action.domain &&
            now - (prev.timestamp || 0) < 3000) {
          // Duplicate within 3 seconds — discard silently
          return reply(sendResponse, { success: true });
        }
      }
    }

    actions.push(action);
    var trimmed = actions.slice(-2500);
    var values = {};
    values[ACTIONS_KEY] = trimmed;
    chrome.storage.local.set(values, function() {
      if (chrome.runtime.lastError) {
        return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
      }
      reply(sendResponse, { success: true });
    });
  });
}

function actionIsReplayable(action) {
  return action && ["INPUT", "SEARCH", "CLICK"].includes(action.type);
}

async function executeWorkflow(tabId, tool, inputValue) {
  var sites = Array.isArray(tool && tool.sites) ? tool.sites : [];
  if (!sites.length) {
    return { success: false, error: "The tool has no captured websites to replay", sites: [] };
  }

  var expectsPrice = Array.isArray(tool.workflow) && tool.workflow.includes("PRICE_DETECTED");
  var results = [];

  for (var i = 0; i < sites.length; i++) {
    var site = sites[i];
    var siteResult = {
      domain: site.domain || "website",
      startUrl: site.startUrl || "",
      status: "running",
      prices: [],
      errors: [],
      actionsReplayed: 0,
      actionsFailed: 0
    };

    if (!site.startUrl) {
      siteResult.status = "failed";
      siteResult.errors.push("No starting URL was recorded for this site");
      results.push(siteResult);
      continue;
    }

    var navigation = await navigateAndWait(tabId, site.startUrl);
    if (!navigation.success) {
      siteResult.status = "failed";
      siteResult.errors.push("Navigation failed: " + navigation.error);
      results.push(siteResult);
      continue;
    }

    var actions = Array.isArray(site.actions) ? site.actions : [];
    for (var j = 0; j < actions.length; j++) {
      var originalAction = actions[j];
      if (!actionIsReplayable(originalAction)) continue;

      var action = Object.assign({}, originalAction);
      if (["INPUT", "SEARCH"].includes(action.type) && inputValue !== undefined && inputValue !== "") {
        action.value = inputValue;
      }

      var response = await sendTabMessage(tabId, { type: "REPLAY_ACTION", action: action }, 15000);
      if (!response || !response.success) {
        var errMsg = (response && response.error) || ("Could not replay " + action.type);
        siteResult.errors.push(errMsg);
        siteResult.actionsFailed++;
      } else {
        siteResult.actionsReplayed++;
      }

      // After a SEARCH, wait for the resulting page navigation to complete
      // before attempting any further actions on the same site.
      if (action.type === "SEARCH") {
        await delay(800); // brief pause for the submit to fire
        await waitForContentScript(tabId, 30, 500); // then wait for new page to load
      } else {
        var waitMs = action.type === "CLICK" ? 1200 : 400;
        await delay(waitMs);
      }
    }

    if (expectsPrice) {
      var priceResponse = await sendTabMessage(tabId, { type: "EXTRACT_PRICE" }, 5000);
      if (priceResponse && priceResponse.success && Array.isArray(priceResponse.prices)) {
        siteResult.prices = priceResponse.prices;
        siteResult.status = siteResult.prices.length ? "complete" : "no_price";
        if (!siteResult.prices.length) siteResult.errors.push("No price found on page");
      } else {
        siteResult.status = "no_price";
        siteResult.errors.push((priceResponse && priceResponse.error) || "Could not extract price");
      }
    } else {
      siteResult.status = siteResult.actionsFailed > 0 ? "complete_with_warnings" : "complete";
    }

    if (siteResult.errors.length && siteResult.status === "complete") {
      siteResult.status = "complete_with_warnings";
    }

    results.push(siteResult);
  }

  var succeeded = results.some(function(r) {
    return ["complete", "complete_with_warnings"].includes(r.status);
  });

  return {
    success: succeeded,
    sites: results,
    finishedAt: Date.now()
  };
}

chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
  if (!message || !message.type) return false;

  if (message.type === "CONTENT_READY") {
    // Tell the newly-loaded content script whether recording is currently active.
    // This reply arrives synchronously (before any user events), eliminating the
    // race between the content script's async storage.get and the user typing.
    chrome.storage.local.get(STATE_KEY, function(stored) {
      var isRecording = Boolean(stored[STATE_KEY] && stored[STATE_KEY].recording);
      reply(sendResponse, { success: true, recording: isRecording });
    });
    return true; // async reply
  }

  if (message.type === "AUTOCRAFT_ACTION") {
    saveAction(message.data, sendResponse);
    return true;
  }

  if (message.type === "GET_ACTIONS") {
    var keys = [ACTIONS_KEY, STATE_KEY, TOOL_KEY, RESULT_KEY];
    chrome.storage.local.get(keys, function(result) {
      if (chrome.runtime.lastError) {
        return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
      }
      reply(sendResponse, {
        success: true,
        actions: Array.isArray(result[ACTIONS_KEY]) ? result[ACTIONS_KEY] : [],
        state: result[STATE_KEY] || { recording: false },
        tool: result[TOOL_KEY] || null,
        result: result[RESULT_KEY] || null
      });
    });
    return true;
  }

  if (message.type === "START_OBSERVATION") {
    setRecording(true, true, sendResponse);
    return true;
  }

  if (message.type === "STOP_OBSERVATION") {
    setRecording(false, false, sendResponse);
    return true;
  }

  if (message.type === "CLEAR_ACTIONS") {
    var clearValues = {};
    clearValues[ACTIONS_KEY] = [];
    clearValues[RESULT_KEY] = null;
    chrome.storage.local.set(clearValues, function() {
      if (chrome.runtime.lastError) {
        return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
      }
      reply(sendResponse, { success: true });
    });
    return true;
  }

  if (message.type === "SAVE_TOOL") {
    var saveValues = {};
    saveValues[TOOL_KEY] = message.tool;
    saveValues[RESULT_KEY] = null;
    chrome.storage.local.set(saveValues, function() {
      if (chrome.runtime.lastError) {
        return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
      }
      reply(sendResponse, { success: true, tool: message.tool });
    });
    return true;
  }

  if (message.type === "DESTROY_TOOL") {
    chrome.storage.local.remove([TOOL_KEY, RESULT_KEY], function() {
      if (chrome.runtime.lastError) {
        return reply(sendResponse, { success: false, error: chrome.runtime.lastError.message });
      }
      reply(sendResponse, { success: true });
    });
    return true;
  }

  if (message.type === "REPLAY_WORKFLOW") {
    chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
      if (chrome.runtime.lastError || !tabs || !tabs[0] || !Number.isInteger(tabs[0].id)) {
        return reply(sendResponse, { success: false, error: "No active browser tab is available", sites: [] });
      }

      var tabId = tabs[0].id;

      chrome.storage.local.get(STATE_KEY, function(stored) {
        var wasRecording = Boolean(stored[STATE_KEY] && stored[STATE_KEY].recording);

        setRecording(false, false, function() {
          var tool = message.tool || { sites: [], workflow: [] };
          executeWorkflow(tabId, tool, message.inputValue)
            .then(function(result) {
              var finalValues = {};
              finalValues[RESULT_KEY] = result;
              finalValues[STATE_KEY] = { recording: wasRecording, updatedAt: Date.now() };
              chrome.storage.local.set(finalValues, function() {
                broadcastRecording(wasRecording);
                reply(sendResponse, result);
              });
            })
            .catch(function(err) {
              var finalValues2 = {};
              finalValues2[STATE_KEY] = { recording: wasRecording, updatedAt: Date.now() };
              chrome.storage.local.set(finalValues2, function() {
                broadcastRecording(wasRecording);
                reply(sendResponse, { success: false, error: err.message, sites: [] });
              });
            });
        });
      });
    });
    return true;
  }

  return false;
});
