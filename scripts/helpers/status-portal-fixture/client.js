/**
 * 受控宿主夹具的浏览器半边：为尚未提供文档级 Portal 标准属性的 dsh 宿主提供
 * 等价 `useDocumentPortal` 根 Hook，以及真实顶栏标题簇的裁剪样式。
 *
 * 真实宿主提供该标准属性时，装配点会拒绝重名贡献；夹具捕获后保留宿主实现，
 * 因此同一组断言在「真 Portal」和「夹具注入的等价 Portal」两条路径上都成立。
 */
window.__ModuleLoader__.load({
  id: "status-portal-fixture",
  factory: (require) => {
    const React = require("react");
    const { createPortal } = require("react-dom");

    /** Document-level Portal: mounts its children on document.body and owns Escape. */
    function DocumentPortal(props) {
      const [host] = React.useState(() => {
        const element = document.createElement("div");
        element.setAttribute("data-status-portal-fixture", "");
        return element;
      });
      React.useLayoutEffect(() => {
        document.body.appendChild(host);
        window.__statusPortalFixture.mounts += 1;
        return () => {
          host.remove();
          window.__statusPortalFixture.unmounts += 1;
        };
      }, [host]);
      React.useEffect(() => {
        if (typeof props.onKeyDown !== "function") return undefined;
        const onKeyDown = (event) => props.onKeyDown(event);
        document.addEventListener("keydown", onKeyDown, true);
        return () => document.removeEventListener("keydown", onKeyDown, true);
      }, [props.onKeyDown]);
      return createPortal(props.children, host);
    }

    /** The host standard seat is consumed as `useDocumentPortal()`; a stable function returning the component matches it. */
    const portalHook = () => DocumentPortal;

    /** The real host title cluster clips its children; the portaled surface must escape it. */
    function clipHeaderTitleCluster() {
      const trigger = document.querySelector("[data-ralphflow-status]");
      if (!trigger) return [];
      const clipped = [];
      for (let node = trigger.parentElement; node && node !== document.body; node = node.parentElement) {
        const className = typeof node.className === "string" ? node.className : "";
        if (!/titleCluster|headerActions/i.test(className)) continue;
        node.style.overflow = "clip";
        node.style.maxHeight = "36px";
        node.dataset.statusClipFixture = "";
        clipped.push(className);
      }
      return clipped;
    }

    function unclipHeader() {
      const nodes = document.querySelectorAll("[data-status-clip-fixture]");
      for (const node of nodes) {
        node.style.removeProperty("overflow");
        node.style.removeProperty("max-height");
        delete node.dataset.statusClipFixture;
      }
      return nodes.length;
    }

    function forceClipPopover() {
      const popover = document.querySelector("[data-ralphflow-status-popover]");
      if (!popover) return false;
      const clip = document.createElement("div");
      clip.setAttribute("data-status-clip-fixture", "forced");
      clip.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:0;overflow:hidden;transform:translateZ(0);z-index:2147483647";
      popover.parentNode.insertBefore(clip, popover);
      clip.appendChild(popover);
      return true;
    }

    function releaseForcedClip() {
      const clip = document.querySelector('[data-status-clip-fixture="forced"]');
      if (!clip) return false;
      const popover = clip.querySelector("[data-ralphflow-status-popover]");
      if (popover) clip.parentNode.insertBefore(popover, clip);
      clip.remove();
      return true;
    }

    window.__statusPortalFixture = {
      injected: false,
      error: null,
      mounts: 0,
      unmounts: 0,
      hook: "documentPortal",
      clipHeaderTitleCluster,
      unclipHeader,
      forceClipPopover,
      releaseForcedClip,
    };

    return {
      name: "status-portal-fixture-client",
      inject: ["slots"],
      apply(ctx) {
        try {
          ctx.slots.provideRoot({ props: { useDocumentPortal: portalHook } });
          window.__statusPortalFixture.injected = true;
        } catch (error) {
          // A real host already owns the standard property; its Portal remains authoritative.
          window.__statusPortalFixture.error = String(error && error.message ? error.message : error);
        }
      },
    };
  },
});
