// SPDX-License-Identifier: Apache-2.0
export const ELEMENT_GEOMETRY = `  const computeRect = (el, offsetX, offsetY, r = __pRect(el)) => {
    return {
      x: Math.round(r.left + offsetX),
      y: Math.round(r.top + offsetY),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  };
`;

export const FORM_TOOL_DISCOVERY = `  const extractFormWebMcpTool = (formEl) => {
    const rawName = __pAttr(formEl, "toolname");
    if (!rawName || !rawName.trim()) return;
    const toolName = __pClean(rawName, 120);
    if (!toolName || seenToolNames.has(toolName)) return;
    seenToolNames.add(toolName);

    const description = __pClean(
      __pAttr(formEl, "tooldescription") || __pAttr(formEl, "aria-label") || __pAttr(formEl, "title") || "",
      240,
    );
    const action = __pAttr(formEl, "action") || undefined;
    const method = (__pAttr(formEl, "method") || "GET").toUpperCase();

    const properties = {};
    const requiredSet = new Set();
    const radioEnums = new Map();

    const controls = __belljarP.querySelectorAll
      ? __belljarP.querySelectorAll.call(formEl, "input, textarea, select")
      : formEl.querySelectorAll("input, textarea, select");

    for (let i = 0; i < controls.length; i++) {
      const ctrl = controls[i];
      const tag = __pTag(ctrl);
      const inputType = tag === "INPUT" ? (__pAttr(ctrl, "type") || "text").toLowerCase() : "";
      if (
        tag === "INPUT" &&
        (inputType === "submit" ||
          inputType === "button" ||
          inputType === "reset" ||
          inputType === "image" ||
          (inputType === "hidden" && !__pHasAttr(ctrl, "toolparamtitle") && !__pHasAttr(ctrl, "toolparamdescription")))
      ) {
        continue;
      }
      const paramName = __pClean(
        __pAttr(ctrl, "toolparamtitle") || __pAttr(ctrl, "name") || __pId(ctrl) || "",
        80,
      );
      if (!paramName) continue;

      const paramDesc = __pClean(
        __pAttr(ctrl, "toolparamdescription") || __pLabelFor(ctrl, MAX_TEXT) || __pAttr(ctrl, "placeholder") || "",
        160,
      );
      const isReq = __pHasAttr(ctrl, "required") || __pAttr(ctrl, "aria-required") === "true";
      if (isReq) requiredSet.add(paramName);

      if (tag === "INPUT" && inputType === "radio") {
        let vals = radioEnums.get(paramName);
        if (!vals) {
          vals = [];
          radioEnums.set(paramName, vals);
        }
        const rv = __pVal(ctrl);
        if (rv && !vals.includes(rv)) vals.push(rv);
        if (!properties[paramName]) {
          properties[paramName] = {
            type: "string",
            ...(paramDesc ? { description: paramDesc } : {}),
            enum: vals,
          };
        }
        continue;
      }

      if (tag === "SELECT") {
        const opts = __belljarP.selectOptions ? __belljarP.selectOptions.call(ctrl) : ctrl.options || [];
        const enumVals = [];
        for (let j = 0; j < opts.length; j++) {
          const ov = __pAttr(opts[j], "value") ?? __pText(opts[j]).trim();
          if (ov && !enumVals.includes(ov)) enumVals.push(ov);
        }
        properties[paramName] = {
          type: "string",
          ...(paramDesc ? { description: paramDesc } : {}),
          ...(enumVals.length > 0 ? { enum: enumVals } : {}),
        };
        continue;
      }

      let schemaType = "string";
      if (tag === "INPUT" && (inputType === "number" || inputType === "range")) {
        schemaType = "number";
      } else if (tag === "INPUT" && inputType === "checkbox") {
        schemaType = "boolean";
      }
      properties[paramName] = {
        type: schemaType,
        ...(paramDesc ? { description: paramDesc } : {}),
      };
    }

    const required = [...requiredSet];
    const tool = {
      name: toolName,
      description,
      inputSchema: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
      source: "declarative_form",
      method,
    };
    if (action) tool.action = action;
    webMcpTools.push(tool);
  };`;

export const FRAME_TRAVERSAL = `      if (tagUpper === "IFRAME" || tagUpper === "FRAME") {
        endLine();
        if (!take()) return leaveOut(el);
        const frameLabel = __pClean(
          __pAttr(el, "title") || __pAttr(el, "name") || __pId(el) || __pAttr(el, "src") || "frame",
          MAX_TEXT,
        );
        lines.push({ depth, head: "iframe", name: frameLabel });
        const doc = __pIframeDoc(el);
        const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
        const fr = __pRect(el);
        if (body) {
          walk(
            body,
            depth + 1,
            { framePath: framePath.concat(frameLabel), frameChain: frameChain.concat(el), offsetX: offsetX + fr.left, offsetY: offsetY + fr.top },
            __pHiddenFrom(body),
            __pStyle(body),
          );
          endLine();
        } else {
          let cs = null;
          try { cs = __belljarP.getComputedStyle ? __belljarP.getComputedStyle.call(globalThis, el) : null; } catch {}
          const padLeft = cs ? Number.parseFloat(cs.paddingLeft) || 0 : 0;
          const padTop = cs ? Number.parseFloat(cs.paddingTop) || 0 : 0;
          const at = { depth: depth + 1, head: "[cross-origin]" };
          lines.push(at);
          crossOriginFrames.push({
            line: at,
            depth: depth + 1,
            rect: computeRect(el, offsetX, offsetY),
            content: {
              x: fr.left + offsetX + (el.clientLeft || 0) + padLeft,
              y: fr.top + offsetY + (el.clientTop || 0) + padTop,
            },
            framePath: framePath.concat(frameLabel),
          });
        }
        return;
      }`;

export const INTERACTIVE_REF = `      const isField = __P_LABEL_CONTROLS.has(tagUpper);
      // Same verdict as __pStrictlyVisible(el): ancestors and self came down the walk, only the box is left.
      const isLeaf =
        __BELLJAR_INTERACTIVE_TAGS.has(tagUpper) ||
        (!/^(?:listbox|combobox|textbox|searchbox)$/.test(role) && __BELLJAR_INTERACTIVE_ROLES.has(role));
      const isClear = interactive && isTransparent(el, style);
      const box = interactive && !hidden && !isClear ? __pRect(el) : null;
      if (interactive && !(box?.width > 0 && box.height > 0)) {
        // Nobody can use it, but what it says may still be there to read, or fade in with what is around it.
        if (isField || (isLeaf && isClear && Number.parseFloat(style?.opacity) <= 0)) return;
      } else if (interactive) {
        if (!take()) return leaveOut(el);
        const prevMeta = el[SLOT.refSymbol];
        let ref = "";
        if (
          prevMeta &&
          typeof prevMeta.ref === "string" &&
          /^@e\\d+$/.test(prevMeta.ref) &&
          !usedRefs.has(prevMeta.ref)
        ) {
          ref = prevMeta.ref;
          const parsedNum = Number.parseInt(ref.slice(2), 10);
          if (Number.isFinite(parsedNum) && parsedNum > nextRefId) {
            nextRefId = parsedNum;
          }
        } else {
          nextRefId++;
          ref = "@e" + nextRefId;
        }
        usedRefs.add(ref);
        interactiveCount++;
        const called = __pGivenName(el, MAX_TEXT);
        const name = __pLabelFor(el, MAX_TEXT, called, tagUpper);
        const given = isField ? name : called;
        const label = called && el.labels?.[0];
        const isLabelled = Boolean(label) && __pClean(__pLabelText(label), MAX_TEXT) === called;
        const words = isField ? (isLabelled ? __pClean(wordsOn(label, "LABEL"), Infinity) : "") : __pClean(wordsOn(el, tagUpper), Infinity);
        const isWord = /[\\p{L}\\p{N}]/u.test(words);
        const baseSig = role + "::" + name;
        const nth = sigCounts.get(baseSig) || 0;
        sigCounts.set(baseSig, nth + 1);
        const signature = baseSig + "::" + nth;
        const rowContext = __pRowContext(el, rowContexts, shapeCache);
        const rowSig = baseSig + "||" + rowContext;
        rowSigCounts.set(rowSig, (rowSigCounts.get(rowSig) || 0) + 1);
        const formScope = __BELLJAR_COMPATIBLE_INPUT_ROLES.has(role) ? __pFormScope(el, formIndexCache) : null;
        const compatScopeKey =
          formScope && name
            ? framePath.join("/") + "::" + (formScope.hasForm ? "f" + formScope.formIndex : "nof") + "::" + name
            : "";
        if (compatScopeKey) {
          compatScopeCounts.set(compatScopeKey, (compatScopeCounts.get(compatScopeKey) || 0) + 1);
        }

        const rect = computeRect(el, offsetX, offsetY, box);
        refs.set(ref, {
          el,
          frameChain,
          role,
          name,
          nameMax: MAX_TEXT,
          baseSig,
          nth,
          signature,
          formScope,
          compatScopeKey,
          rowContext,
          rowSig,
          rect,
          expectedCount: 0,
          expectedRowSigCount: 0,
          expectedCompatibleCount: 0,
        });
        __layoutState.rects.set(el, rect);
        try {
          el[SLOT.refSymbol] = { snapshotId: SNAPSHOT_ID, ref, signature };
        } catch {}

        const tag = tagUpper.toLowerCase();
        const node = {
          ref,
          role,
          tag,
          signature,
          rect,
        };
        // What is chosen in a list that is no <select> is its value, not its name.
        const isValue = !isField && isWord && given && given !== words && words.length <= MAX_TEXT && /^(?:combobox|spinbutton|slider)$/.test(role);
        node.name = (isWord && !isValue && (isLeaf ? words : __pClean(words, MAX_GROUP_NAME))) || given || name || words || undefined;
        if (isValue) node.value = __pClean(words, MAX_TEXT);
        else if (!isField && given && given !== node.name) node.label = given;
        const shadowDepth = __pShadowDepth(el);
        if (shadowDepth > 0) node.shadowDepth = shadowDepth;
        if (framePath.length > 0) node.framePath = framePath;
        if (tag === "input" || tag === "textarea" || tag === "select") {
          const val = __pVal(el);
          if (val !== undefined && val !== "") {
            const inputType = (__pAttr(el, "type") || "").toLowerCase();
            node.value = inputType === "password" ? "[REDACTED]" : __pClean(val, MAX_TEXT);
          }
          const ph = __pAttr(el, "placeholder");
          if (ph) node.placeholder = __pClean(ph, MAX_TEXT);
        }
        if (tag === "a") {
          const href = __pAttr(el, "href");
          if (href) node.href = href;
        }
        if (__pDisabled(el)) node.disabled = true;
        if (role === "checkbox" || role === "radio" || role === "switch") {
          node.checked = __pChecked(el);
        }
        if (__pAttr(el, "aria-expanded") !== null) {
          node.expanded = __pAttr(el, "aria-expanded") === "true";
        }
        if (__pAttr(el, "aria-selected") !== null) {
          node.selected = __pAttr(el, "aria-selected") === "true";
        }
        nodes[ref] = node;

        const control = { ref };
        const address = node.href ? addressOf(el, node.href) : "";
        if (address !== (node.href || "")) control.address = address;
        if ((isLeaf || isValue) && role !== "link" && role !== "button" && !__belljarP.querySelector.call(el, CONTROLS)) {
          addField(control, node.name || "", depth);
        } else if (isLeaf) {
          if (!isInLine && !solid) endLine();
          add(control, depth);
          if (!isInLine && !solid) endLine();
        } else {
          // What it says is below, with the controls in it, or if that is one line of text, on its own.
          if (given) {
            node.name = given;
            delete node.label;
          }
          if (INCLUDE_TEXT) control.words = given;
          const others = interactiveCount;
          const hasMore = around({ depth, control }, () => walk(el, depth + 1, place, hidden, style));
          if (!hasMore || control.words === node.name) delete control.words;
          // Words of a control inside are the name of that one.
          if (!given && interactiveCount > others) delete node.name;
        }
        return;
      }`;

export const MODEL_CONTEXT_TOOLS = `  // Passive WebMCP inspection of native document.modelContext / navigator.modelContext (zero writes/globals).
  try {
    const mc =
      (typeof document !== "undefined" && "modelContext" in document ? document.modelContext : null) ||
      (typeof navigator !== "undefined" && "modelContext" in navigator ? navigator.modelContext : null);
    if (mc && typeof mc === "object") {
      let rawTools = [];
      if (typeof mc.getTools === "function") {
        const list = mc.getTools();
        if (Array.isArray(list)) rawTools = list;
      } else if (Array.isArray(mc.tools)) {
        rawTools = mc.tools;
      } else if (mc.tools && typeof mc.tools.values === "function") {
        rawTools = Array.from(mc.tools.values());
      }
      for (let i = 0; i < rawTools.length; i++) {
        const t = rawTools[i];
        if (!t || typeof t !== "object" || typeof t.name !== "string" || !t.name.trim()) continue;
        const tName = __pClean(t.name, 120);
        if (!tName || seenToolNames.has(tName)) continue;
        seenToolNames.add(tName);
        const schema =
          t.inputSchema && typeof t.inputSchema === "object"
            ? t.inputSchema
            : { type: "object", properties: {} };
        webMcpTools.push({
          name: tName,
          description: typeof t.description === "string" ? __pClean(t.description, 240) : "",
          inputSchema: schema,
          source: "model_context",
          ...(t.annotations && typeof t.annotations.readOnlyHint === "boolean"
            ? { readOnlyHint: t.annotations.readOnlyHint }
            : {}),
        });
      }
    }
  } catch {}`;
