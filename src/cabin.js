{
  const ENCODER = new TextEncoder();
  const DECODER = new TextDecoder();
  const WASM = { href: null, wasm: null };
  const REFRESH_SYMBOL = Symbol("REFRESH_SYMBOL");

  /** @type {AbortController | undefined} */
  let refreshAbortController = undefined;
  /**
   * Number of events being handled. While there are any, the root element has the `cabin-busy`
   * class, e.g. to delay styles of elements disabled meanwhile (`.when_busy(...)`).
   * Not on `<body>`, as page navigations patch its attributes.
   */
  let busy = 0;
  /** URL (without hash) of the current page, used to ignore hash-only history changes */
  let currentPath = `${location.pathname}${location.search}`;

  /**
   * @return {Promise<WebAssembly.WebAssemblyInstantiatedSource?}
   */
  async function loadWasm() {
    const path = document.querySelector("link[rel='cabin-components'][type='application/wasm']");
    if (path && path.href) {
      // Cache the promise (which also caches a failed load), so that concurrent events don't
      // load it multiple times and a failure isn't retried on every event.
      if (path.href !== WASM.href) {
        WASM.href = path.href;
        WASM.wasm = instantiateWasm(path.href);
      }
      return WASM.wasm;
    }

    return null;
  }

  /**
   * @param {string} href
   * @return {Promise<WebAssembly.WebAssemblyInstantiatedSource?>}
   */
  async function instantiateWasm(href) {
    try {
      const wasm = await WebAssembly.instantiateStreaming(fetch(href), {
        env: {
          error(msgPtr, msgLen) {
            loadWasm().then((wasm) => {
              const data = new Uint8Array(wasm.instance.exports.memory.buffer, msgPtr, msgLen);
              const msg = DECODER.decode(data);
              wasm.instance.exports.dealloc(msgPtr, msgLen);
              throw new Error(msg);
            });
          },
        },
      });
      wasm.instance.exports.init_panic_hook();
      return wasm;
    } catch (err) {
      console.error("failed to load components.wasm: ", err);
      return null;
    }
  }

  /**
   * @param {string | Symbol} eventId
   * @param {object | FormData} payload
   * @param {Node} target
   * @param {AbortController | undefined} abortController
   * @param {Map<HTMLElement, bool> | undefined} disabledBefore
   * @param {Map<HTMLElement, bool> | undefined} readOnlyBefore
   */
  async function update(eventId, payload, target, abortController, disabledBefore, readOnlyBefore) {
    // Captured before `eventId` is reassigned below
    const retryEventId = eventId;
    const retry = () => update(retryEventId, payload, target);
    const isRefresh = eventId == REFRESH_SYMBOL;
    if (isRefresh) {
      eventId = "";
    }

    if (typeof eventId !== "string") {
      throw new TypeError("event id must be a string");
    }

    const signal = abortController?.signal;
    if (signal?.aborted) {
      return;
    }

    try {
      let state = undefined;
      if (
        target.firstChild &&
        target.firstChild instanceof HTMLScriptElement &&
        target.firstChild.getAttribute("type") === "application/json"
      ) {
        state = target.firstChild.textContent;
      }

      if (target instanceof CabinBoundary) {
        const name = target.getAttribute("name");
        const wasm = await loadWasm();
        if (wasm && wasm.instance.exports[name] && !(payload instanceof FormData)) {
          console.log("using wasm component");

          const event = `{"eventId":${JSON.stringify(eventId)},"payload":${JSON.stringify(payload)}${
            state ? `,"state":${state}` : ""
          }}`;
          const eventUtf8 = ENCODER.encode(event);
          const eventPtr = wasm.instance.exports.alloc(eventUtf8.length);
          new Uint8Array(wasm.instance.exports.memory.buffer, eventPtr, eventUtf8.length).set(
            eventUtf8,
          );
          const outPtr = wasm.instance.exports.alloc(4);
          const len = wasm.instance.exports[name](eventPtr, eventUtf8.length, outPtr);
          wasm.instance.exports.dealloc(eventPtr, eventUtf8.length);
          if (len > 0) {
            const view = new DataView(wasm.instance.exports.memory.buffer);
            const ptr = view.getInt32(outPtr, true);
            wasm.instance.exports.dealloc(outPtr, 4);

            const html = DECODER.decode(wasm.instance.exports.memory.buffer.slice(ptr, ptr + len));
            wasm.instance.exports.dealloc(ptr, len);

            patch(html, target, disabledBefore, readOnlyBefore);

            return;
          } else {
            wasm.instance.exports.dealloc(outPtr, 4);
            console.warn("using wasm component failed, falling back to using serveer component");
          }
        } else if (wasm && wasm.instance.exports[name] && payload instanceof FormData) {
          console.warn("cannot use wasm components for form submissions (yet)");
        }
      }

      /** @type {RequestInit} */
      const req = (() => {
        if (payload instanceof FormData) {
          const formData = new FormData();
          formData.append("event_id", eventId);
          formData.append("state", new Blob([state ?? ""], { type: "application/json" }));
          formData.append(
            "payload",
            new Blob(
              [
                new URLSearchParams(
                  Array.from(payload.entries()).filter(([, v]) => !(v instanceof File)),
                ).toString(),
              ],
              {
                type: "application/x-www-form-urlencoded",
              },
            ),
          );
          for (const [k, v] of payload) {
            if (v instanceof File) {
              formData.append(k, v);
            }
          }
          return {
            signal,
            method: "PUT",
            headers: {
              "x-cabin": "boundary",
            },
            body: formData,
          };
        } else {
          return {
            signal,
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "x-cabin": "boundary",
            },
            body: `{"eventId":${JSON.stringify(eventId)},"payload":${JSON.stringify(payload)}${
              state ? `,"state":${state}` : ""
            }}`,
          };
        }
      })();
      const endpoint =
        target instanceof CabinBoundary
          ? `/__boundary/${target.getAttribute("name")}`
          : location.href;
      const res = await fetch(endpoint, req);
      if (signal?.aborted) {
        return;
      }

      // A `cabin::Redirect`, turned into a 204 by `cabin_service::redirects` so that `fetch`
      // doesn't follow it
      const redirectTo = res.headers.get("x-cabin-redirect");
      if (redirectTo) {
        // Only follow http(s) redirects (prevents e.g. `javascript:` URLs)
        const to = new URL(redirectTo, location.href);
        if (to.protocol !== "http:" && to.protocol !== "https:") {
          throw new Error(`refusing to follow redirect to ${to.href}`);
        }
        window.location = to.href;
        return;
      }

      if (res.redirected) {
        // Some other redirect (e.g. to a login page) was followed, which isn't meant to be
        // patched into the boundary
        window.location = res.url;
        return;
      }

      if (!target.parentNode) {
        return;
      }

      const headerEventId = res.headers.get("cabin-event");
      const headerPayload = res.headers.get("cabin-event-payload");
      if (headerEventId && headerPayload) {
        target.dispatchEvent(
          new CustomEvent("cabinFire", {
            detail: {
              eventId: headerEventId,
              // percent-encoded, as browsers decode header values as latin-1
              payload: JSON.parse(decodeURIComponent(headerPayload)),
            },
            bubbles: true,
          }),
        );
      }

      if (res.status === 204) {
        return;
      }

      if (res.status !== 200) {
        // Lets the app handle the error (by calling `preventDefault()`), e.g. ask for a missing
        // authorization and then `retry()` the request. The page stays as it is meanwhile.
        const handled = !target.dispatchEvent(
          new CustomEvent("cabinError", {
            detail: { status: res.status, headers: res.headers, retry },
            bubbles: true,
            cancelable: true,
          }),
        );
        if (handled) {
          return;
        }
        throw new Error(`received unexpected status code: ${res.status}`);
      }

      const html = await res.text();
      patch(html, target, disabledBefore, readOnlyBefore);

      const rewriteUrl = res.headers.get("location");
      if (!isRefresh && rewriteUrl && `${location.pathname}${location.search}` !== rewriteUrl) {
        history.pushState(null, undefined, rewriteUrl);
        currentPath = `${location.pathname}${location.search}`;
      }

      const newTitle = res.headers.get("x-cabin-title");
      if (newTitle) {
        // percent-encoded, as browsers decode header values as latin-1
        document.title = decodeURIComponent(newTitle);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        // ignore
      } else {
        throw err;
      }
    }
  }

  /**
   * @param {string} html
   * @param {Node} target
   * @param {Map<HTMLElement, bool> | undefined} disabledBefore
   * @param {Map<HTMLElement, bool> | undefined} readOnlyBefore
   */
  function patch(html, target, disabledBefore, readOnlyBefore) {
    console.time("patch");
    const template = document.createElement("template");
    template.innerHTML = html;

    if (template.content.firstElementChild instanceof HTMLStyleElement) {
      const style = template.content.removeChild(template.content.firstElementChild);
      const hash = style.getAttribute("hash");
      if (!hash || !document.head.querySelector(`style[hash="${hash}"]`)) {
        document.head.appendChild(style);
      }
    } else if (
      template.content.firstElementChild instanceof HTMLTemplateElement &&
      template.content.firstElementChild.id === "cabin-head"
    ) {
      const headTemplate = template.content.removeChild(template.content.firstElementChild);
      patchChildren(document.head, headTemplate.content, {});
    }

    if (
      template.content.firstElementChild instanceof HTMLTemplateElement &&
      template.content.firstElementChild.id === "cabin-body"
    ) {
      const bodyTemplate = template.content.removeChild(template.content.firstElementChild);
      bodyTemplate.removeAttribute("id");
      patchAttributes(document.body, bodyTemplate, disabledBefore, readOnlyBefore);
      patchChildren(document.body, bodyTemplate.content, {}, disabledBefore, readOnlyBefore);
    } else {
      patchChildren(target, template.content, {}, disabledBefore, readOnlyBefore);
    }

    console.timeEnd("patch");
  }

  /**
   * @param {HTMLElement} el
   * @param {string} eventName
   * @param {Object} opts
   * @param {bool?} opts.preventDefault - whether the default of the event should be prevented
   * @param {bool?} opts.disable - whether the element should be disabled while the event is handled
   * @param {bool?} opts.disableForm - whether to disable the target's form (but only up to the next
   * boundary)
   * @param {(e: Event) => Record<string, any>} opts.eventPayload - custom event payload
   * @param {number} opts.debounce - if set, the event execution is debounced by the given
   * milliseconds
   */
  function setUpEventListener(el, eventName, opts) {
    const attrName = `cabin-${eventName}`;

    /**
     * @this {HTMLElement}
     * @param {Event} e
     */
    async function handleEvent(e) {
      /** @type {Element} */
      let node = e.target;
      /** @type {string | undefined} */
      let eventId = undefined;

      // Find first ascendant that defines the event
      do {
        eventId =
          e.detail?.eventId ?? e.submitter?.getAttribute(attrName) ?? node.getAttribute(attrName);
        if (!eventId) {
          continue;
        } else {
          break;
        }
      } while ((node = node.parentElement));
      if (!node) {
        return;
      }

      // The boundary only intercepts certain events (read on each event, as the attribute might
      // have been patched)
      if (el instanceof CabinBoundary) {
        const events = boundaryEvents(el);
        if (events.size > 0 && !events.has(eventId)) {
          return;
        }
      }

      if (opts.disable && node.disabled) {
        return;
      }

      // No ascendant found, look for top-level boundaries instead
      if (eventName === "cabinFire" && el === document && !e.detail.isForwarded) {
        let handled = false;
        const boundaries = Array.from(document.querySelectorAll("cabin-boundary")).filter(
          (boundary) => boundaryEvents(boundary).has(eventId),
        );
        let boundary;
        outer: while ((boundary = boundaries.pop())) {
          // ensure it's a top-level boundary (ie doesn't have a parent boundary with that handles
          // the same event)
          for (const b of boundaries) {
            if (b.contains(boundary)) {
              continue outer;
            }
          }

          boundary.dispatchEvent(
            new CustomEvent("cabinFire", {
              detail: { ...e.detail, isForwarded: true },
              bubbles: true,
            }),
          );

          handled = true;
        }
        if (handled) {
          return;
        }
      }

      // The internal state/view of the boundary is possibly going to change due to this event. To
      // force an update for the boundary if any ascendent changes, remove their hash attributes.
      if (el !== document) {
        let el = this;
        do {
          el.removeAttribute("hash");
        } while ((el = el.parentElement));
      }

      // Note: `e.preventDefault()` doesn't seem to take full effect when called after
      // `abortController.abort()`, so ensure it stays before that
      e.stopPropagation();
      const isSubmitEvent = eventName === "submit";
      if ((opts.preventDefault && !(node instanceof HTMLInputElement)) || isSubmitEvent) {
        e.preventDefault();
      }

      // Only one concurrent event execution per boundary
      if (this.abortController) {
        this.abortController.abort();
      }

      /** @type {Map<HTMLElement, bool>} */
      const disabledBefore = new Map();
      /** @type {Map<HTMLElement, bool>} */
      const readOnlyBefore = new Map();

      const abortController = (this.abortController = new AbortController());
      abortController.abort = function () {
        if (abortController.signal.aborted) {
          return;
        }

        AbortController.prototype.abort.call(this);

        // restore disabled states
        for (const [el, before] of disabledBefore) {
          if (el.parentNode && before !== undefined) {
            el.disabled = before;
          }
        }

        // restore readOnly states
        for (const [el, before] of readOnlyBefore) {
          if (el.parentNode && before !== undefined) {
            el.readOnly = before;
          }
        }

        // the controller outlives the request, don't keep the elements alive through it
        disabledBefore.clear();
        readOnlyBefore.clear();
      };

      // Do not make the parent function async to ensure e.preventDefault() and e.stopPropagation()
      // are not postponed by the promise.
      if (opts.debounce) {
        await new Promise((resolve) => setTimeout(resolve, opts.debounce));
        if (abortController.signal.aborted) {
          return;
        }
      }

      try {
        let payload;
        if (isSubmitEvent && !node.hasAttribute(`${attrName}-payload`)) {
          // Include the submitter's name/value (only supported for SubmitEvents)
          payload = new FormData(node, e instanceof SubmitEvent ? e.submitter : undefined);
        } else if (opts?.eventPayload) {
          // Placeholders are matched including their quotes and replaced with the JSON encoded
          // value. A replacer function is used so that `$` patterns in values aren't interpreted.
          payload = JSON.parse(
            Object.entries(opts.eventPayload(e)).reduce(
              (result, [placeholder, value]) =>
                result.replaceAll(placeholder, () => JSON.stringify(value)),
              node.getAttribute(`${attrName}-payload`),
            ),
          );
        } else {
          payload =
            e.detail && typeof e.detail === "object" && "payload" in e.detail
              ? e.detail.payload
              : JSON.parse(node.getAttribute(`${attrName}-payload`));
        }

        if (busy++ === 0) {
          document.documentElement.classList.add("cabin-busy");
        }
        // Every request ends by aborting its controller, which dispatches this synchronously with
        // the patch and the restored states (or in a microtask right after them), so that their
        // style changes already see the class removed
        abortController.signal.addEventListener(
          "abort",
          () => {
            if (--busy === 0) {
              document.documentElement.classList.remove("cabin-busy");
            }
          },
          { once: true },
        );

        if (isSubmitEvent) {
          // disable whole form
          for (const el of node.elements) {
            disabledBefore.set(el, el.disabled);
            el.disabled = true;
          }
        } else if (opts.disableForm) {
          /** @type {HTMLFormElement?} */
          let form = isSubmitEvent ? node : node.form;
          if (form?.elements) {
            for (const el of form.elements) {
              if (this.contains(el)) {
                if ("readOnly" in el.constructor.prototype) {
                  readOnlyBefore.set(el, el.readOnly);
                  el.readOnly = true;
                } else {
                  disabledBefore.set(el, el.disabled);
                  el.disabled = true;
                }
              }
            }
          }
        } else if (opts.disable) {
          disabledBefore.set(node, node.disabled);
          node.disabled = true;
        }

        // Don't change checkbox/radio inputs right away, as the server is going to decide the
        // outcome
        if (
          node instanceof HTMLInputElement &&
          (node.type === "checkbox" || node.type === "radio")
        ) {
          node.checked = !node.checked;
        }

        await update(
          eventId,
          payload,
          el == document ? document.body : el,
          abortController,
          disabledBefore,
          readOnlyBefore,
        );

        // Restore disabled states first, as disabled controls are not validated
        abortController.abort();
        if (isSubmitEvent && node.parentNode) {
          node.reportValidity();
        }
      } catch (err) {
        throw err;
      } finally {
        abortController.abort(); // restore disabled states
      }
    }

    el.addEventListener(eventName, function (e) {
      handleEvent.call(this, e).catch((err) => {
        console.error(err);
      });
    });
  }

  /**
   * @param {Node} rootBefore
   * @param {Node} rootAfter
   * @param {Record<string, Node>} orphanKeyed
   * @param {Map<HTMLElement, bool> | undefined} disabledBefore
   * @param {Map<HTMLElement, bool> | undefined} readOnlyBefore
   */
  function patchChildren(rootBefore, rootAfter, orphanKeyed, disabledBefore, readOnlyBefore) {
    // console.log("apply", rootBefore, rootAfter);

    let nodeBefore = rootBefore.firstChild;
    let nodeAfter = rootAfter.firstChild;

    // Neither node has children, done here
    if (!nodeBefore && !nodeAfter) {
      return;
    }

    /** @type {Node | null} */
    let nextBefore = null;
    /** @type {Node | null} */
    let nextAfter = null;

    do {
      nextBefore = null;
      nextAfter = null;
      // console.log(nodeBefore, "vs", nodeAfter);

      if (!nodeAfter) {
        // console.log("removed", nodeBefore);
        nextBefore = nodeBefore.nextSibling;
        rootBefore.removeChild(nodeBefore);
        continue;
      }

      // This node and all its next siblings are new nodes and can be directly added
      if (nodeBefore === null) {
        // console.log("append new", nodeAfter, "and siblings");
        const fragment = document.createDocumentFragment();
        let node = nodeAfter;
        while (node) {
          let next = node.nextSibling;
          if (isKeyedElement(node)) {
            // Only checking orphan nodes as there are no siblings remaining to check anyway
            const previous = orphanKeyed[node.id];
            if (previous) {
              // console.log(`found existing ${node.id} and moved it into place`);
              fragment.appendChild(previous);
              delete orphanKeyed[node.id];
              node = next;
              continue;
            }
          }
          fragment.appendChild(node);
          node = next;
        }

        rootBefore.appendChild(fragment);
        return;
      }

      // re-use if found somewhere else in the tree
      if (
        isKeyedElement(nodeAfter) &&
        (!isKeyedElement(nodeBefore) || nodeBefore.id !== nodeAfter.id)
      ) {
        const previous = document.getElementById(nodeAfter.id) ?? orphanKeyed[nodeAfter.id];
        nextBefore = nodeBefore;
        nextAfter = nodeAfter.nextSibling;
        if (previous && (!previous.parentNode || previous.parentNode == nodeBefore.parentNode)) {
          // console.log(`found existing ${nodeAfter.id} and moved it into place`);
          rootBefore.insertBefore(previous, nodeBefore);
          delete orphanKeyed[nodeAfter.id];
          nodeBefore = previous;
        } else {
          // console.log("new iter item, move new into place");
          rootBefore.insertBefore(nodeAfter, nodeBefore);
          continue;
        }
      }

      // type changed, replace completely
      else if (
        nodeBefore.nodeType !== nodeAfter.nodeType ||
        nodeBefore.nodeName !== nodeAfter.nodeName
      ) {
        // console.log("replace due to type change");
        nextBefore = nodeBefore.nextSibling;
        nextAfter = nodeAfter.nextSibling;
        rootBefore.replaceChild(nodeAfter, nodeBefore);

        // Keep it around in case it got moved
        if (isKeyedElement(nodeBefore)) {
          orphanKeyed[nodeBefore.id] = nodeBefore;
        }

        continue;
      }

      switch (nodeAfter.nodeType) {
        case Node.COMMENT_NODE:
          if (nodeAfter.data !== nodeBefore.data) {
            nodeBefore.data = nodeAfter.data;
          }
          break;

        case Node.ELEMENT_NODE:
          // skip sub-tree if hash is unchanged
          if (
            nodeBefore.hasAttribute("hash") &&
            nodeAfter.hasAttribute("hash") &&
            nodeBefore.getAttribute("hash") == nodeAfter.getAttribute("hash")
          ) {
            // console.log("skip due to unchanged hash");
            break;
          }

          // console.log("patch attributes");
          patchAttributes(nodeBefore, nodeAfter, disabledBefore, readOnlyBefore);
          patchChildren(nodeBefore, nodeAfter, orphanKeyed, disabledBefore, readOnlyBefore);
          break;

        case Node.TEXT_NODE:
          if (nodeAfter.textContent !== nodeBefore.textContent) {
            // console.log("update text");
            nodeBefore.textContent = nodeAfter.textContent;
          } else {
            // console.log("text is unchanged");
          }
          break;
      }
    } while (
      (nextAfter !== null || nextBefore !== null
        ? ((nodeAfter = nextAfter), (nodeBefore = nextBefore))
        : ((nodeAfter = nodeAfter?.nextSibling), (nodeBefore = nodeBefore?.nextSibling)),
      nodeAfter || nodeBefore)
    );
  }

  /**
   * @param {Element} childBefore
   * @param {Element} childAfter
   * @param {Map<HTMLElement, bool> | undefined} disabledBefore
   * @param {Map<HTMLElement, bool> | undefined} readOnlyBefore
   */
  function patchAttributes(childBefore, childAfter, disabledBefore, readOnlyBefore) {
    const oldAttributeNames = new Set(childBefore.getAttributeNames());
    if (childBefore instanceof HTMLInputElement) {
      if (childBefore.type === "checkbox" || childBefore.type === "radio") {
        oldAttributeNames.add("checked");
      } else {
        oldAttributeNames.add("value");
      }
    } else if (childBefore instanceof HTMLOptionElement) {
      oldAttributeNames.add("selected");
    }
    if (childBefore instanceof HTMLInputElement || childBefore instanceof HTMLTextAreaElement) {
      oldAttributeNames.add("disabled");
      oldAttributeNames.add("readonly");
    }

    for (const name of childAfter.getAttributeNames()) {
      oldAttributeNames.delete(name);

      if (ignoreAttribute(childAfter, name)) {
        continue;
      }

      const newValue = childAfter.getAttribute(name);
      switch (name) {
        case "value":
          // Using `.getAttribute("value")` instead of `.value` to keep local state unless it is an
          // intentional change from the server.
          if (childBefore.getAttribute("value") !== newValue) {
            // console.log("update attribute", name);
            childBefore.setAttribute("value", newValue);
            childBefore.value = newValue;
          }
          break;
        case "checked":
          if (childBefore.checked !== childAfter.checked) {
            // console.log("update attribute", name);
            childBefore.checked = childAfter.checked;
          }
          break;
        case "selected":
          if (childBefore.selected !== childAfter.selected) {
            // console.log("update attribute", name);
            childBefore.selected = childAfter.selected;
          }
          break;
        case "disabled":
        case "readonly": {
          // Elements temporarily disabled/made read-only while an event is handled get restored
          // afterwards, so update the state to restore to instead of the element itself.
          const before = name === "disabled" ? disabledBefore : readOnlyBefore;
          if (before?.has(childBefore)) {
            before.set(childBefore, true);
          } else if (childBefore.getAttribute(name) !== newValue) {
            childBefore.setAttribute(name, newValue);
          }
          break;
        }
        default:
          if (childBefore.getAttribute(name) !== newValue) {
            // console.log("update attribute", name);
            childBefore.setAttribute(name, newValue);
          }
      }
    }

    // delete attributes that are not set anymore
    for (const name of oldAttributeNames) {
      if (ignoreAttribute(childBefore, name)) {
        continue;
      }
      // console.log("remove attribute", name);
      switch (name) {
        case "value":
          childBefore.removeAttribute("value");
          // Only form controls have a value that is detached from the attribute
          if (
            childBefore instanceof HTMLInputElement ||
            childBefore instanceof HTMLTextAreaElement ||
            childBefore instanceof HTMLSelectElement
          ) {
            childBefore.value = "";
          }
          break;
        case "checked":
          childBefore.checked = false;
          break;
        case "selected":
          childBefore.selected = false;
          break;
        case "disabled":
        case "readonly": {
          const before = name === "disabled" ? disabledBefore : readOnlyBefore;
          if (before?.has(childBefore)) {
            before.set(childBefore, false);
          } else {
            childBefore.removeAttribute(name);
          }
          break;
        }
        default:
          childBefore.removeAttribute(name);
          break;
      }
    }
  }

  /**
   * @param {Element} el
   * @param {string} attr
   */
  function ignoreAttribute(el, attr) {
    switch (el.nodeName) {
      case "DIALOG":
        return attr === "open";
      default:
        return false;
    }
  }

  /**
   * @param {Node} node
   * @return {boolean}
   */
  function isKeyedElement(node) {
    return node.nodeType === Node.ELEMENT_NODE && node.nodeName === "CABIN-KEYED";
  }

  /**
   * @param {Element} boundary
   * @return {Set<string>} the events the boundary handles
   */
  function boundaryEvents(boundary) {
    return new Set((boundary.getAttribute("events") ?? "").split(",").filter((s) => s.length > 0));
  }

  /**
   * @param {HTMLElement} el
   */
  function setupEventListeners(el) {
    setUpEventListener(el, "click", {
      preventDefault: true,
      disable: true,
    });

    setUpEventListener(el, "mouseup", {});
    setUpEventListener(el, "transitionend", {});
    setUpEventListener(el, "animationend", {});
    setUpEventListener(el, "change", {
      eventPayload: (e) => ({
        '"_##InputValue"': e.target.value,
        '"_##InputChecked"': e.target.checked,
      }),
      disableForm: true,
    });
    setUpEventListener(el, "input", {
      debounce: 500,
      eventPayload: (e) => ({
        '"_##InputValue"': e.target.value,
        '"_##InputChecked"': e.target.checked,
      }),
    });
    setUpEventListener(el, "submit", {
      preventDefault: true,
      disableForm: true,
    });
    setUpEventListener(el, "cabinFire", {});
  }

  class CabinBoundary extends HTMLElement {
    constructor() {
      super();

      setupEventListeners(this);
    }
  }

  customElements.define("cabin-boundary", CabinBoundary);

  setupEventListeners(document);

  document.addEventListener("cabinRefresh", async function () {
    // Force update all boundary content
    for (let el of document.querySelectorAll("cabin-boundary")) {
      do {
        el.removeAttribute("hash");
      } while ((el = el.parentElement) && !(el instanceof CabinBoundary));
    }

    // Only the latest refresh is applied
    refreshAbortController?.abort();
    const abortController = (refreshAbortController = new AbortController());
    await update(REFRESH_SYMBOL, {}, document.body, abortController);
  });

  window.addEventListener("popstate", () => {
    const path = `${location.pathname}${location.search}`;
    if (path === currentPath) {
      // only the hash changed
      return;
    }
    currentPath = path;
    document.dispatchEvent(new CustomEvent("cabinRefresh"));
  });

  window.addEventListener("pageshow", function (e) {
    // if loaded from cache, refresh page data
    if (e.persisted) {
      document.dispatchEvent(new CustomEvent("cabinRefresh"));
    }
  });
}
