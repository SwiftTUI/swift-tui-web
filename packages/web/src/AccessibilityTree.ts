import { accessibilityParentIndices } from "./AccessibilityParents.ts";
import { AccessibilityRequests } from "./AccessibilityRequests.ts";
import {
  presentSelection,
  selectionFocusElement,
} from "./AccessibilitySelection.ts";
import type { BrowserEditingSession } from "./BrowserEditingSession.ts";
import { documentMirror, nativeMirror } from "./BrowserTextMirror.ts";
import type {
  HostWireAccessibilityAction,
  HostWireAccessibilityActionResponse,
  HostWireAccessibilityAnnouncement,
  HostWireAccessibilityFocusRequest,
  HostWireAccessibilityNode,
  HostWireRect,
} from "./HostWireTransport.ts";
import {
  normalizeLiveRegion,
  normalizePoliteness,
} from "./normalizeWireTokens.ts";

interface AccessibilityTreeMetrics {
  cellWidth: number;
  cellHeight: number;
}

interface AccessibilityTreePresentationOptions {
  epoch?: number;
  synchronizeFocus?: boolean;
  actionResponse?: HostWireAccessibilityActionResponse;
  focusRequest?: HostWireAccessibilityFocusRequest;
}

interface RoleMapping {
  role?: string;
  level?: number;
}

/**
 * A frame node keyed for presentation. `id` is unique in the frame, and
 * `parentId` and relationship ids name those keys; `wireId` is the id the
 * frame carried, which duplicate siblings share.
 */
type PresentedAccessibilityNode = HostWireAccessibilityNode & {
  wireId: string;
};

/**
 * An element created for a node that takes actions, as its listeners see it.
 * The element outlives the frame that created it, so its listeners hold the
 * node's key and read the node's current model on every event.
 */
interface ActionableControl {
  /** The presentation key of the node the element was created for. */
  id: string;
  element: HTMLElement;
  /** The tag the element was created with. */
  tag: string;
}

export class AccessibilityTreeMounter {
  readonly element: HTMLElement;
  readonly announcerElement: HTMLElement;
  readonly navigationElement: HTMLDetailsElement;
  private presentedEpoch?: number;
  private hasPresentedSession = false;
  private readonly categorySelect: HTMLSelectElement;
  private readonly targetSelect: HTMLSelectElement;
  private readonly navigationGo: HTMLButtonElement;
  private navigationGroups = new Map<string, HostWireAccessibilityNode[]>();
  // Also unique when independent bundles each include a copy of the runtime.
  private readonly domIdentity = Array.from(
    crypto.getRandomValues(new Uint32Array(4)),
    (part) => part.toString(16),
  ).join("-");

  private nodesById = new Map<string, HTMLElement>();
  private actionGroupsById = new Map<string, HTMLElement>();
  private previousLabelsById = new Map<string, string>();
  private hasLiveRegionBaseline = false;

  private readingText = new WeakMap<HTMLElement, Text>();
  private modelsById = new Map<string, PresentedAccessibilityNode>();
  private readonly keysByElement = new WeakMap<Element, string>();
  private presenting = false;
  private readonly requests = new AccessibilityRequests();
  private pendingValues = new Map<string, bigint>();
  private readonly pendingTextRanges = new WeakMap<HTMLElement, bigint>();
  private pendingFocus?: { id: string; requestID: bigint };
  private runtimeFocusedElement?: HTMLElement;
  private pendingMenu?: { trigger: string; last: boolean };
  private pendingMenuReturn?: string;
  private appliedAssistiveFocusGeneration = -1n;
  private preedit?: HTMLSpanElement;
  private metrics?: AccessibilityTreeMetrics;
  private readonly composing = new WeakSet<HTMLElement>();
  private readonly textSelections = new WeakMap<
    HTMLElement,
    { text: string; anchor: number; head: number }
  >();
  private readonly compositionCommits = new WeakMap<HTMLElement, string>();
  private readonly nativeEchoes = new WeakMap<
    HTMLElement,
    { inputType?: string; compositionText?: string }
  >();

  get hasInteractiveControls(): boolean {
    return [...this.modelsById.values()].some((node) => this.isTabStop(node));
  }

  /** Advance synchronously through supported controls, retaining browser exits. */
  advanceFocus(backward: boolean): boolean {
    const controls = [
      ...this.element.querySelectorAll<HTMLElement>("[tabindex='0']"),
    ];
    const current = controls.indexOf(document.activeElement as HTMLElement);
    if (current < 0) return false;
    const next = controls[current + (backward ? -1 : 1)];
    if (!next) return false;
    next.focus();
    return true;
  }

  private isTabStop(node: HostWireAccessibilityNode): boolean {
    return (
      !!this.sendAction &&
      !!node.actionTarget &&
      node.isEnabled !== false &&
      (!!node.actions?.includes("focus") ||
        (node.role === "tab" && !!node.actions?.includes("accessibilityFocus")))
    );
  }

  private enclosingMenu(
    node: HostWireAccessibilityNode,
    models = this.modelsById,
  ): HostWireAccessibilityNode | undefined {
    const seen = new Set<string>();
    let parent = node.parentId;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const model = models.get(parent);
      if (model?.role === "menu") return model;
      parent = model?.parentId;
    }
    return undefined;
  }

  private menuItems(
    menu: HostWireAccessibilityNode,
  ): HostWireAccessibilityNode[] {
    return [...this.modelsById.values()].filter(
      (node) =>
        this.enclosingMenu(node)?.id === menu.id && this.isTabStop(node),
    );
  }

  private focusControl(
    node: HostWireAccessibilityNode,
    editing?: BrowserEditingSession,
  ): void {
    const element = this.nodesById.get(node.id);
    if (!element || !node.actionTarget) return;
    element.focus({ preventScroll: true });
    if (this.presenting && node.actions?.includes("focus")) {
      const target = node.actionTarget;
      const requestID = this.requests.issue(target);
      if (this.pendingFocus) this.requests.cancel(this.pendingFocus.requestID);
      this.pendingFocus = { id: node.id, requestID };
      const send = () =>
        this.sendAction?.(target, { action: "focus" }, String(requestID));
      if (editing)
        editing.controlAction(node, "focus", String(requestID), send);
      else send();
    }
  }

  private setMenuExpanded(
    trigger: HostWireAccessibilityNode | undefined,
    expanded: boolean,
  ): boolean {
    if (
      !trigger?.actionTarget ||
      trigger.isEnabled === false ||
      !trigger.actions?.includes("setValue")
    )
      return false;
    this.sendAction?.(
      trigger.actionTarget,
      { action: "setValue", value: { type: "boolean", value: expanded } },
      String(this.requests.issue(trigger.actionTarget)),
    );
    return true;
  }

  constructor(
    private readonly sendAction?: (
      target: string,
      request: HostWireAccessibilityAction,
      requestID: string,
    ) => void,
    private readonly openLink?: (url: string) => void,
    private readonly editing?: BrowserEditingSession,
  ) {
    this.navigationElement = document.createElement("details");
    this.navigationElement.hidden = true;
    this.navigationElement.className = "webhost-scene__content-navigation";
    const summary = document.createElement("summary");
    summary.textContent = "Navigate content";
    const categoryLabel = document.createElement("label");
    categoryLabel.textContent = "Content group ";
    this.categorySelect = document.createElement("select");
    categoryLabel.append(this.categorySelect);
    const targetLabel = document.createElement("label");
    targetLabel.textContent = "Destination ";
    this.targetSelect = document.createElement("select");
    targetLabel.append(this.targetSelect);
    this.navigationGo = document.createElement("button");
    this.navigationGo.type = "button";
    this.navigationGo.textContent = "Go to content";
    this.navigationElement.append(
      summary,
      categoryLabel,
      targetLabel,
      this.navigationGo,
    );
    this.categorySelect.addEventListener("change", () =>
      this.refreshNavigationTargets(),
    );
    this.navigationGo.addEventListener("click", () => {
      const node = this.modelsById.get(this.targetSelect.value);
      const target = node ? this.nodesById.get(node.id) : undefined;
      if (
        !node?.actionTarget ||
        !target ||
        !node.actions?.includes("accessibilityFocus")
      )
        return;
      // Navigation changes semantic review only; the control's ordinary DOM
      // focus listener must not also move the application's keyboard focus.
      this.presenting = true;
      try {
        target.focus();
      } finally {
        this.presenting = false;
      }
      this.sendAction?.(
        node.actionTarget,
        { action: "accessibilityFocus" },
        String(this.requests.issue(node.actionTarget)),
      );
    });

    this.element = document.createElement("div");
    this.element.className = "webhost-scene__accessibility-tree";
    // Assistive focus outlines use these elements' real bounds. Hide only
    // their paint, preserving the full scene geometry and semantic hierarchy.
    this.element.style.position = "absolute";
    this.element.style.inset = "0";
    this.element.style.opacity = "0";
    this.element.style.pointerEvents = "none";
    // Only native controls opt into pointer input over their placed routes.
    this.element.style.zIndex = "3";

    this.announcerElement = document.createElement("div");
    this.announcerElement.className = "webhost-scene__accessibility-announcer";
    this.announcerElement.setAttribute("aria-atomic", "true");
    this.announcerElement.setAttribute("aria-live", "polite");
    applyScreenReaderOnlyStyle(this.announcerElement);
  }

  present(
    nodes: HostWireAccessibilityNode[],
    metrics: AccessibilityTreeMetrics,
    announcements: HostWireAccessibilityAnnouncement[] = [],
    options: AccessibilityTreePresentationOptions = {},
  ): void {
    if (this.hasPresentedSession && this.presentedEpoch !== options.epoch)
      this.resetSession();
    this.metrics = metrics;
    this.presentedEpoch = options.epoch;
    this.hasPresentedSession = true;
    this.presenting = true;
    try {
      this.presentFrame(nodes, metrics, announcements, options);
    } finally {
      // A rejected DOM hierarchy or host exception must not suppress every
      // subsequent user action after a valid frame recovers the scene.
      this.presenting = false;
    }
  }

  private presentFrame(
    nodes: HostWireAccessibilityNode[],
    metrics: AccessibilityTreeMetrics,
    announcements: HostWireAccessibilityAnnouncement[],
    options: AccessibilityTreePresentationOptions,
  ): void {
    const activeBeforePresentation = document.activeElement;
    const reviewedID = activeBeforePresentation
      ? this.keysByElement.get(activeBeforePresentation)
      : undefined;
    const reviewedModel = reviewedID
      ? this.modelsById.get(reviewedID)
      : undefined;
    const reviewedMenu = reviewedModel
      ? this.enclosingMenu(reviewedModel)
      : undefined;
    const menuReturn =
      this.pendingMenuReturn ?? reviewedMenu?.properties?.labelledBy?.[0];
    // Nodes the app marked hidden stay out of the assistive-technology tree.
    // Hidden is per-node on the wire, so children of a hidden node re-parent
    // to the mount root.
    const visibleNodes = presentationNodes(
      nodes.filter((node) => !node.hidden),
    ).map((node) => ({
      ...node,
      liveRegion: normalizeLiveRegion(node.liveRegion),
    }));
    const normalizedAnnouncements = announcements.map((announcement) => ({
      ...announcement,
      politeness: normalizePoliteness(announcement.politeness),
    }));
    this.requests.retainTargets(
      new Set(
        visibleNodes.flatMap((node) =>
          node.actionTarget ? [node.actionTarget] : [],
        ),
      ),
    );
    if (options.actionResponse) this.requests.settle(options.actionResponse);
    const previousById = this.nodesById;
    const nextById = new Map<string, HTMLElement>();
    const modelsById = new Map(visibleNodes.map((node) => [node.id, node]));

    for (const node of visibleNodes) {
      const existing = previousById.get(node.id);
      const tag = this.elementTag(node);
      const previousModel = this.modelsById.get(node.id);
      const reusable =
        existing?.tagName.toLowerCase() === tag &&
        previousModel?.actionTarget === node.actionTarget &&
        // Never turn a live password input into a cleartext element, even
        // when a host reuses the same semantic identifier and action target.
        (previousModel?.role === "secureField") ===
          (node.role === "secureField") &&
        previousModel?.selection?.pattern === node.selection?.pattern;
      const element = reusable ? existing : this.createElement(node, tag);
      if (!reusable) {
        if (existing) this.clearEditable(existing);
        existing?.remove();
        this.pendingValues.delete(node.id);
        if (this.pendingFocus?.id === node.id) this.pendingFocus = undefined;
      }
      this.applyNodeAttributes(
        element,
        node,
        metrics,
        node.parentId ? modelsById.get(node.parentId) : undefined,
      );
      nextById.set(node.id, element);
    }

    for (const id of previousById.keys()) {
      if (!nextById.has(id)) {
        const removed = previousById.get(id);
        if (removed) {
          this.clearEditable(removed);
          removed.remove();
        }
        this.pendingValues.delete(id);
        this.actionGroupsById.get(id)?.remove();
        this.actionGroupsById.delete(id);
        if (this.pendingFocus?.id === id) this.pendingFocus = undefined;
      }
    }

    this.nodesById = nextById;
    this.modelsById = modelsById;
    for (const node of visibleNodes) {
      const element = nextById.get(node.id);
      if (element) this.applyRelationships(element, node, nextById);
    }
    const childOffsets = new Map<HTMLElement, number>();

    for (const node of visibleNodes) {
      const element = nextById.get(node.id);
      if (!element) {
        continue;
      }

      const parent = node.parentId ? nextById.get(node.parentId) : undefined;
      // Preserve DOM focus/selection when the same nodes remain in order.
      const container = parent ?? this.element;
      const offset = childOffsets.get(container) ?? 0;
      if (container.children[offset] !== element) {
        container.insertBefore(element, container.children[offset] ?? null);
      }
      const group = this.presentCustomActions(node, element);
      if (group && container.children[offset + 1] !== group)
        container.insertBefore(group, container.children[offset + 1] ?? null);
      childOffsets.set(container, offset + (group ? 2 : 1));
    }

    // Roving tab focus follows review across repaints; activation remains
    // explicit because changing the Swift panel may perform asynchronous work.
    const tabGroups = new Map<
      string | undefined,
      HostWireAccessibilityNode[]
    >();
    for (const node of visibleNodes)
      if (node.role === "tab") {
        const group = tabGroups.get(node.parentId) ?? [];
        group.push(node);
        tabGroups.set(node.parentId, group);
      }
    for (const group of tabGroups.values()) {
      const enabled = group.filter((node) => this.isTabStop(node));
      const chosen =
        enabled.find(
          (node) => this.nodesById.get(node.id) === activeBeforePresentation,
        ) ??
        enabled.find((node) => node.properties?.selected) ??
        enabled[0];
      for (const node of group) {
        const element = this.nodesById.get(node.id);
        if (element) element.tabIndex = node === chosen ? 0 : -1;
      }
      if (
        (options.synchronizeFocus ?? true) &&
        reviewedModel?.role === "tab" &&
        reviewedModel.parentId === group[0]?.parentId &&
        !enabled.some(
          (node) => this.nodesById.get(node.id) === activeBeforePresentation,
        ) &&
        chosen?.actionTarget &&
        (!options.focusRequest ||
          BigInt(options.focusRequest.generation) <=
            this.appliedAssistiveFocusGeneration)
      ) {
        this.nodesById.get(chosen.id)?.focus({ preventScroll: true });
        this.sendAction?.(
          chosen.actionTarget,
          { action: "accessibilityFocus" },
          String(this.requests.issue(chosen.actionTarget)),
        );
      }
    }
    for (const menu of visibleNodes.filter((node) => node.role === "menu")) {
      const items = this.menuItems(menu);
      const selected =
        items.find(
          (node) => this.nodesById.get(node.id) === activeBeforePresentation,
        ) ?? items[0];
      for (const item of items) {
        const element = this.nodesById.get(item.id);
        if (element) element.tabIndex = item === selected ? 0 : -1;
      }
    }
    const newAppFocus =
      options.focusRequest &&
      BigInt(options.focusRequest.generation) >
        this.appliedAssistiveFocusGeneration;
    if ((options.synchronizeFocus ?? true) && !newAppFocus) {
      if (this.pendingMenu) {
        const trigger = this.modelsById.get(this.pendingMenu.trigger);
        const menu = trigger?.properties?.controls
          ?.map((id) => this.modelsById.get(id))
          .find((node) => node?.role === "menu");
        if (menu) {
          const items = this.menuItems(menu);
          const destination = this.pendingMenu.last ? items.at(-1) : items[0];
          if (destination) this.focusControl(destination);
          this.pendingMenu = undefined;
        } else if (!trigger) this.pendingMenu = undefined;
      }
      if (
        menuReturn &&
        (!reviewedID ||
          !this.modelsById.has(reviewedID) ||
          this.pendingMenuReturn)
      ) {
        const trigger = this.modelsById.get(menuReturn);
        if (
          trigger?.properties?.expanded === false &&
          this.isTabStop(trigger)
        ) {
          this.focusControl(trigger);
          this.pendingMenuReturn = undefined;
        }
      }
    }
    this.refreshNavigation(visibleNodes);
    this.announceLiveRegionChanges(visibleNodes, normalizedAnnouncements);

    const assistiveRequest = options.focusRequest;
    const requestGeneration = assistiveRequest
      ? BigInt(assistiveRequest.generation)
      : undefined;
    const applyAssistiveRequest =
      (options.synchronizeFocus ?? true) &&
      requestGeneration !== undefined &&
      requestGeneration > this.appliedAssistiveFocusGeneration;
    if (applyAssistiveRequest && assistiveRequest) {
      this.appliedAssistiveFocusGeneration = requestGeneration;
      const target = visibleNodes.find(
        (node) => node.actionTarget === assistiveRequest.target,
      );
      if (assistiveRequest.target !== undefined && target) {
        // A native focus event during presentation does not echo back to
        // Swift. An assistive editor may have no visual keyboard region, so
        // request its versioned editing grant and queue early input behind it.
        if (
          this.editing?.negotiated &&
          target.isAccessibilityFocused &&
          !target.isFocused &&
          !this.editing.matches(target.actionTarget) &&
          this.pendingFocus?.id !== target.id &&
          target.isEnabled !== false &&
          (target.role === "textField" ||
            target.role === "secureField" ||
            target.role === "textEditor")
        )
          this.focusControl(target, this.editing);
        else this.nodesById.get(target.id)?.focus({ preventScroll: true });
      } else if (
        assistiveRequest.target === undefined &&
        this.element.contains(document.activeElement)
      ) {
        (document.activeElement as HTMLElement)?.blur();
      }
    }

    const focused = visibleNodes.find((node) => node.isFocused);
    const element = focused ? this.nodesById.get(focused.id) : undefined;
    const pending = this.pendingFocus;
    const focusAcknowledged =
      pending !== undefined && !this.requests.has(pending.requestID);
    // Reconcile a focus response only while the user is still on its target.
    // Moving to a disabled node or outside the scene produces no newer runtime
    // focus request, but must still supersede an in-flight assistive request.
    const synchronize = focusAcknowledged
      ? (this.nodesById.get(pending.id)?.contains(activeBeforePresentation) ??
        false)
      : element !== this.runtimeFocusedElement ||
        element === activeBeforePresentation;
    this.runtimeFocusedElement = element;
    if (focusAcknowledged) {
      this.pendingFocus = undefined;
    }
    if (
      (options.synchronizeFocus ?? true) &&
      !applyAssistiveRequest &&
      synchronize &&
      element &&
      this.pendingFocus === undefined
    ) {
      // An unchanged runtime focus is state, not a new request to take focus.
      // Repaints must let assistive navigation leave editable controls.
      const focusElement = selectionFocusElement(element);
      if (document.activeElement !== focusElement)
        focusElement.focus?.({ preventScroll: true });
    }
  }

  textInputAt(x: number, y: number): HostWireAccessibilityNode | undefined {
    return [...this.modelsById.values()].reverse().find((node) => {
      if (
        !node.actionTarget ||
        node.hidden ||
        node.isEnabled === false ||
        !["textField", "textEditor", "secureField"].includes(node.role)
      )
        return false;
      const [left, top, width, height] = node.rect;
      return x >= left && x < left + width && y >= top && y < top + height;
    });
  }

  focusTextInput(node: HostWireAccessibilityNode): void {
    this.nodesById.get(node.id)?.focus({ preventScroll: true });
  }

  focusEditor(): void {
    const node = [...this.modelsById.values()].find((item) =>
      this.editing?.matches(item.actionTarget),
    );
    if (node) this.nodesById.get(node.id)?.focus({ preventScroll: true });
  }

  resetSession(): void {
    this.dismissPreedit();
    this.presentedEpoch = undefined;
    this.hasPresentedSession = false;
    this.requests.reset();
    this.pendingMenu = undefined;
    this.pendingMenuReturn = undefined;
    this.hasLiveRegionBaseline = false;
    for (const element of this.nodesById.values()) {
      this.clearEditable(element);
    }
    this.nodesById.clear();
    this.actionGroupsById.clear();
    this.modelsById.clear();
    this.previousLabelsById.clear();
    this.pendingValues.clear();
    this.pendingFocus = undefined;
    this.runtimeFocusedElement = undefined;
    this.appliedAssistiveFocusGeneration = -1n;
    this.element.replaceChildren();
    this.announcerElement.replaceChildren();
    this.refreshNavigation([]);
  }

  dispose(): void {
    this.resetSession();
    this.navigationElement.remove();
  }

  private refreshNavigation(nodes: HostWireAccessibilityNode[]): void {
    this.navigationGroups = new Map();
    for (const node of nodes) {
      if (
        !node.label?.trim() ||
        !node.actionTarget ||
        !node.actions?.includes("accessibilityFocus")
      )
        continue;
      for (const category of node.navigationCategories ?? []) {
        const entries = this.navigationGroups.get(category) ?? [];
        entries.push(node);
        this.navigationGroups.set(category, entries);
      }
    }
    this.navigationElement.hidden = this.navigationGroups.size === 0;
    this.setNavigationOptions(
      this.categorySelect,
      [...this.navigationGroups.keys()].map((name) => [name, name]),
    );
    this.refreshNavigationTargets();
  }

  private refreshNavigationTargets(): void {
    const entries = this.navigationGroups.get(this.categorySelect.value) ?? [];
    this.setNavigationOptions(
      this.targetSelect,
      entries.map((node) => [node.id, node.label ?? ""]),
    );
    this.navigationGo.disabled = entries.length === 0;
  }

  private setNavigationOptions(
    select: HTMLSelectElement,
    entries: [string, string][],
  ): void {
    if (
      select.options.length === entries.length &&
      entries.every(
        ([value, label], index) =>
          select.options[index]?.value === value &&
          select.options[index]?.textContent === label,
      )
    )
      return;
    const selected = select.value;
    select.replaceChildren(
      ...entries.map(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        return option;
      }),
    );
    if (entries.some(([value]) => value === selected)) select.value = selected;
  }

  private clearEditable(element: HTMLElement): void {
    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA")
      (element as HTMLInputElement).value = "";
    this.compositionCommits.delete(element);
    this.nativeEchoes.delete(element);
    if (this.composing.delete(element)) this.dismissPreedit();
    this.textSelections.delete(element);
  }

  private elementTag(node: HostWireAccessibilityNode): string {
    if (node.role === "link") return "a";
    if (node.selection && ["menu", "list"].includes(node.selection.pattern))
      return "select";
    if (!node.actionTarget || !this.sendAction) return "div";
    if (node.role === "stepper" && !node.actions?.includes("setValue"))
      return "div";
    if (node.role === "textEditor") return "textarea";
    if (["textField", "secureField", "slider", "stepper"].includes(node.role))
      return "input";
    return "div";
  }

  private presentCustomActions(
    node: HostWireAccessibilityNode,
    owner: HTMLElement,
  ): HTMLElement | undefined {
    const names =
      node.actionTarget && this.sendAction && node.actions?.includes("custom")
        ? (node.customActions ?? [])
        : [];
    let group = this.actionGroupsById.get(node.id);
    if (!names.length) {
      group?.remove();
      this.actionGroupsById.delete(node.id);
      return undefined;
    }
    if (!group) {
      group = document.createElement("div");
      group.setAttribute("role", "group");
      this.actionGroupsById.set(node.id, group);
      for (const type of ["click", "pointerdown", "pointerup", "pointermove"])
        group.addEventListener(type, (event) => event.stopPropagation());
      group.addEventListener("keydown", (event) => {
        if (event.key !== "Tab" && event.key !== "Escape")
          event.stopPropagation();
      });
    }
    group.setAttribute("aria-label", `${node.label ?? "Control"} actions`);
    group.style.cssText = owner.style.cssText;
    // The editor exposes its command menu through the keyboard and the
    // visible Edit button. Keep individual actions available to assistive
    // navigation without inserting dozens of Tab stops between text fields.
    const editingActions =
      this.editing?.negotiated &&
      (node.role === "textEditor" ||
        node.role === "textField" ||
        node.role === "secureField");
    const previous = new Map(
      Array.from(group.children, (child) => [
        child.textContent,
        child as HTMLButtonElement,
      ]),
    );
    for (const [index, name] of names.entries()) {
      let button = previous.get(name);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.textContent = name;
        button.addEventListener("click", (event) => {
          const current = this.modelsById.get(node.id);
          if (
            this.actionGroupsById.get(node.id) !== group ||
            !current?.actionTarget ||
            current.isEnabled === false ||
            this.blocksCustomAction(current) ||
            !current.customActions?.includes(name)
          )
            return;
          if (this.editing?.matches(current.actionTarget))
            this.editing.clipboard.beginAction(event);
          this.sendAction?.(
            current.actionTarget,
            { action: "custom", name },
            String(this.requests.issue(current.actionTarget)),
          );
        });
      }
      previous.delete(name);
      button.disabled =
        node.isEnabled === false || this.blocksCustomAction(node);
      button.tabIndex = button.disabled || editingActions ? -1 : 0;
      if (group.children[index] !== button)
        group.insertBefore(button, group.children[index] ?? null);
    }
    for (const button of previous.values()) button.remove();
    return group;
  }

  private blocksCustomAction(node: HostWireAccessibilityNode): boolean {
    if (node.properties?.readOnly !== true) return false;
    // A selectable-only editor advertises its review operations. The runtime
    // verifies each name against that restricted command set at dispatch.
    return !(
      this.editing?.negotiated &&
      (node.role === "textEditor" || node.role === "textField") &&
      node.actions?.includes("selectText") &&
      !node.actions.includes("editText")
    );
  }

  /**
   * Creates the element for `node`. An element whose node takes actions also
   * gets its listeners here, once: the element is reused while the node keeps
   * its tag, action target and selection pattern.
   */
  private createElement(
    node: HostWireAccessibilityNode,
    tag: string,
  ): HTMLElement {
    const element = document.createElement(tag);
    // Reuse looks up this exact presentation key. Encoding a deep path as
    // DOM-safe code points is only necessary when the element is created.
    element.id = `swifttui-a11y-${this.domIdentity}-${stableDOMId(node.id)}`;
    if (!node.actionTarget || !this.sendAction) return element;
    const control: ActionableControl = { id: node.id, element, tag };
    const presentsSelection = !!node.selection;
    this.listenForFocus(control, presentsSelection);
    if (presentsSelection) {
      this.listenForNativeSelection(control);
      return element;
    }
    this.listenForActivation(control);
    element.addEventListener("keydown", (event) =>
      this.handleKeyDown(control, event),
    );
    if (tag !== "div") this.listenForNativeEditing(control);
    return element;
  }

  /**
   * The current model of the node a control presents, or nothing once another
   * element presents that node or the node has left the tree.
   */
  private currentModel(
    control: ActionableControl,
  ): PresentedAccessibilityNode | undefined {
    return this.nodesById.get(control.id) === control.element
      ? this.modelsById.get(control.id)
      : undefined;
  }

  /**
   * Sends `request` for a control's node, unless a frame is being presented
   * or the node in its current state does not take the action.
   */
  private sendControlAction(
    control: ActionableControl,
    request: HostWireAccessibilityAction,
  ): void {
    const model = this.currentModel(control);
    if (
      this.presenting ||
      !model?.actionTarget ||
      !acceptsAction(model, request.action)
    )
      return;
    const requestID = this.requests.issue(model.actionTarget);
    this.trackReply(control, request.action, requestID);
    const target = model.actionTarget;
    const send = () => this.sendAction?.(target, request, String(requestID));
    if (this.editing)
      this.editing.controlAction(
        model,
        request.action,
        String(requestID),
        send,
      );
    else send();
  }

  /**
   * Records what the reply to a request will settle. A value request
   * supersedes a pending text range. A focus request supersedes the pending
   * focus request, and so does an activation while a focus is pending on this
   * control.
   */
  private trackReply(
    control: ActionableControl,
    action: HostWireAccessibilityAction["action"],
    requestID: bigint,
  ): void {
    if (action === "selectText") {
      // A browser caret move owns a range within this text, never its value.
      this.pendingTextRanges.set(control.element, requestID);
    } else if (action === "setValue" || action === "editText") {
      this.pendingTextRanges.delete(control.element);
      this.pendingValues.set(control.id, requestID);
    }
    if (
      action === "focus" ||
      (action === "activate" && this.pendingFocus?.id === control.id)
    ) {
      // Activation can redirect runtime focus before the producer paints the
      // preceding focus reply. The new intent owns reconciliation on this
      // element; a reply for a different request or target still cannot do it.
      if (this.pendingFocus) this.requests.cancel(this.pendingFocus.requestID);
      this.pendingFocus = { id: control.id, requestID };
    }
  }

  /**
   * Reports focus entering and leaving a control. A selection control holds
   * its options as native children, so it listens for the bubbling events and
   * does not report a blur when focus moves between those children.
   */
  private listenForFocus(
    control: ActionableControl,
    presentsSelection: boolean,
  ): void {
    const { element } = control;
    element.addEventListener(presentsSelection ? "focusin" : "focus", () => {
      this.sendControlAction(control, { action: "focus" });
      this.sendControlAction(control, { action: "accessibilityFocus" });
    });
    element.addEventListener(
      presentsSelection ? "focusout" : "blur",
      (event) => {
        if (
          presentsSelection &&
          element.contains((event as FocusEvent).relatedTarget as Node)
        )
          return;
        this.sendControlAction(control, { action: "accessibilityBlur" });
      },
    );
  }

  /**
   * A selection control leaves its keys, presses and popup to the browser and
   * reports only the option the user chose.
   */
  private listenForNativeSelection(control: ActionableControl): void {
    const { element } = control;
    // A native option press must not also enter the surface pointer route,
    // which would steal focus and prevent the input's default activation.
    keepPointerEventsLocal(element);
    element.addEventListener("change", (event) => {
      event.stopPropagation();
      const input = event.target as HTMLInputElement | HTMLSelectElement;
      const option = this.currentModel(control)?.selection?.options.find(
        (option) => option.id === input.value,
      );
      if (
        !option?.isEnabled ||
        (input instanceof HTMLInputElement && !input.checked)
      )
        return;
      this.sendControlAction(control, {
        action: "setValue",
        value: { type: "text", value: option.id },
      });
    });
    // Native selection owns arrows, type-ahead, activation and popup dismissal.
    // Let Tab reach the scene's synchronous traversal without forwarding a
    // second copy of a selection key to Swift.
    element.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") event.stopPropagation();
    });
    element.addEventListener("click", (event) => event.stopPropagation());
  }

  /** A click activates the control's node, unless an anchor spends it on its link. */
  private listenForActivation(control: ActionableControl): void {
    const { element, tag } = control;
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      if (tag === "a" && this.followLink(control, event)) return;
      this.sendControlAction(control, { action: "activate" });
    });
    if (tag === "a") keepPointerEventsLocal(element);
  }

  /**
   * Lets a click on an anchor open its destination: through the host's link
   * opener when there is one and the node carries a text destination,
   * otherwise through the anchor's own `href`. Returns whether the click was
   * spent on the link. When it was not, native navigation is cancelled and the
   * click activates the node instead.
   */
  private followLink(control: ActionableControl, event: Event): boolean {
    const model = this.currentModel(control);
    if (
      model?.opensLink &&
      model.isEnabled !== false &&
      model.properties?.readOnly !== true
    ) {
      if (this.openLink && model.value?.type === "text") {
        event.preventDefault();
        this.openLink(model.value.value);
        return true;
      }
      if (control.element.hasAttribute("href")) return true;
    }
    event.preventDefault();
    return false;
  }

  /**
   * Routes a key pressed on a control through the steps below, in order. A
   * step that spends the key ends the route. Outside a composition, Tab is
   * left alone so that it reaches the scene's traversal.
   */
  private handleKeyDown(
    control: ActionableControl,
    event: KeyboardEvent,
  ): void {
    const model = this.currentModel(control);
    if (this.isCompositionKey(control.element, event)) {
      event.stopPropagation();
      return;
    }
    if (!model) return;
    // A native selectionchange may be deferred until after the next key.
    // Snapshot it first so a rapid select-all and cut/copy/paste use the
    // range the user is seeing, including a backward selection.
    if (this.editing?.editor && this.editing.matches(model.actionTarget))
      this.reportNativeSelection(control);
    this.nativeEchoes.delete(control.element);
    if (this.editing?.key(event, model.actionTarget)) {
      this.suppressNativeEcho(control.element);
      return;
    }
    // The browser owns unclaimed modified commands. In particular, a
    // Command+Return must never activate a control as an ordinary Return.
    if (
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.defaultPrevented ||
      event.cancelable === false
    ) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Tab") return;
    // Protect a native read-only input even before Swift grants focus.
    // A negotiated editor otherwise leaves uncaptured keys to the browser.
    if (this.blockReadOnlyDeletion(model, event)) return;
    if (
      event.shiftKey ||
      (this.editing?.negotiated &&
        (model.role === "textEditor" ||
          model.role === "textField" ||
          model.role === "secureField"))
    ) {
      event.stopPropagation();
      return;
    }
    const menu = this.enclosingMenu(model);
    if (this.closeMenuOnKey(menu, event)) return;
    // An Escape that closes no menu stays with the scene's keyboard route.
    if (event.key === "Escape") return;
    if (this.openMenuOnKey(model, event)) return;
    if (this.moveWithinMenuOnKey(menu, model, event)) return;
    if (this.clickAnchorOnEnter(control, event)) return;
    if (this.moveBetweenTabsOnKey(model, event)) return;
    this.handleControlKey(control, model, event);
  }

  /**
   * Whether a key belongs to an input method. Candidate navigation and
   * confirmation belong to the native editor. Safari may deliver the
   * confirming Enter after compositionend, with isComposing already false but
   * the IME process-key code still present.
   */
  private isCompositionKey(
    element: HTMLElement,
    event: KeyboardEvent,
  ): boolean {
    return (
      this.composing.has(element) ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === "Dead" ||
      event.key === "Process"
    );
  }

  /**
   * Escape or Left Arrow inside a menu asks the menu's trigger to collapse
   * it. Focus returns to the trigger once a frame shows the menu collapsed.
   */
  private closeMenuOnKey(
    menu: HostWireAccessibilityNode | undefined,
    event: KeyboardEvent,
  ): boolean {
    if (!menu || !["Escape", "ArrowLeft"].includes(event.key)) return false;
    const triggerID = menu.properties?.labelledBy?.[0];
    if (
      !triggerID ||
      !this.setMenuExpanded(this.modelsById.get(triggerID), false)
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    this.pendingMenuReturn = triggerID;
    return true;
  }

  /**
   * An arrow key on a menu trigger opens its menu and enters it: Up at the
   * last item, Down or Right at the first. A menu that is already open takes
   * focus at once; one that is opening takes it when a frame brings its items.
   */
  private openMenuOnKey(
    model: HostWireAccessibilityNode,
    event: KeyboardEvent,
  ): boolean {
    if (
      model.properties?.popup !== "menu" ||
      !["ArrowDown", "ArrowUp", "ArrowRight"].includes(event.key)
    )
      return false;
    const opened = model.properties.expanded === true;
    if (!opened && !this.setMenuExpanded(model, true)) return false;
    event.preventDefault();
    event.stopPropagation();
    const last = event.key === "ArrowUp";
    const controlled = this.controlledMenu(model);
    if (opened && controlled) {
      const items = this.menuItems(controlled);
      const destination = last ? items.at(-1) : items[0];
      if (destination) this.focusControl(destination);
    } else this.pendingMenu = { trigger: model.id, last };
    return true;
  }

  /** The menu a trigger controls, when the current frame presents it. */
  private controlledMenu(
    trigger: HostWireAccessibilityNode,
  ): HostWireAccessibilityNode | undefined {
    return trigger.properties?.controls
      ?.map((id) => this.modelsById.get(id))
      .find((node) => node?.role === "menu");
  }

  /** Up, Down, Home and End move focus between the items of the enclosing menu. */
  private moveWithinMenuOnKey(
    menu: HostWireAccessibilityNode | undefined,
    model: HostWireAccessibilityNode,
    event: KeyboardEvent,
  ): boolean {
    if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
      return false;
    event.preventDefault();
    event.stopPropagation();
    const destination = this.moveRovingTabStop(
      this.menuItems(menu),
      model,
      event.key,
      "ArrowUp",
    );
    if (destination) this.focusControl(destination);
    return true;
  }

  /** Enter on an anchor produces one click, without a second key route. */
  private clickAnchorOnEnter(
    control: ActionableControl,
    event: KeyboardEvent,
  ): boolean {
    if (control.tag !== "a" || event.key !== "Enter") return false;
    event.stopPropagation();
    // An anchor with a destination generates the click natively.
    if (!control.element.hasAttribute("href")) {
      event.preventDefault();
      control.element.click();
    }
    return true;
  }

  /**
   * Left, Right, Home and End move focus between the tabs of one tab list.
   * Selecting the focused tab stays an explicit activation.
   */
  private moveBetweenTabsOnKey(
    model: HostWireAccessibilityNode,
    event: KeyboardEvent,
  ): boolean {
    if (
      model.role !== "tab" ||
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    const peers = [...this.modelsById.values()].filter(
      (node) =>
        node.role === "tab" &&
        node.parentId === model.parentId &&
        this.isTabStop(node),
    );
    const destination = this.moveRovingTabStop(
      peers,
      model,
      event.key,
      "ArrowLeft",
    );
    if (destination) this.nodesById.get(destination.id)?.focus();
    return true;
  }

  /**
   * Picks the peer a roving key moves to from `model` and makes it the only
   * tab stop among `peers`. Home and End pick the ends; `backwardKey` picks
   * the previous peer and any other key the next, wrapping around.
   */
  private moveRovingTabStop(
    peers: HostWireAccessibilityNode[],
    model: HostWireAccessibilityNode,
    key: string,
    backwardKey: string,
  ): HostWireAccessibilityNode | undefined {
    const index = peers.findIndex((node) => node.id === model.id);
    const destination =
      peers[rovingIndex(peers.length, index, key, backwardKey)];
    if (!destination) return undefined;
    for (const peer of peers) {
      const target = this.nodesById.get(peer.id);
      if (target) target.tabIndex = peer === destination ? 0 : -1;
    }
    return destination;
  }

  /**
   * WebKit treats Backspace in a read-only editor as browser navigation.
   * Keep review inside the application while allowing selection/copy keys.
   */
  private blockReadOnlyDeletion(
    model: HostWireAccessibilityNode,
    event: KeyboardEvent,
  ): boolean {
    if (
      model.properties?.readOnly !== true ||
      (event.key !== "Backspace" && event.key !== "Delete")
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  /**
   * The last step of the key route. Enter in a native single-line field goes
   * on to the scene. Every other key stops here, and one that steps, sets or
   * activates the control sends that action.
   */
  private handleControlKey(
    control: ActionableControl,
    model: HostWireAccessibilityNode,
    event: KeyboardEvent,
  ): void {
    // Native editing owns text and clipboard keys. Submit still follows the
    // existing focused runtime keyboard path for single-line fields.
    if (
      control.tag !== "div" &&
      event.key === "Enter" &&
      model.role !== "textEditor"
    )
      return;
    event.stopPropagation();
    const request = requestForKey(model, control.tag, event.key);
    if (request) {
      event.preventDefault();
      this.sendControlAction(control, request);
    }
  }

  /**
   * Canceling a captured key normally suppresses all browser editing events.
   * Some input services still send beforeinput or input in the same task.
   * A fresh key or a new composition always starts a new gesture.
   */
  private suppressNativeEcho(
    element: HTMLElement,
    inputType?: string,
    compositionText?: string,
  ): void {
    const token = { inputType, compositionText };
    this.nativeEchoes.set(element, token);
    setTimeout(() => {
      if (this.nativeEchoes.get(element) === token)
        this.nativeEchoes.delete(element);
    }, 0);
  }

  private isNativeEcho(
    element: HTMLElement,
    { inputType, data }: InputEvent,
  ): boolean {
    const echo = this.nativeEchoes.get(element);
    if (!echo) return false;
    return (
      !echo.inputType ||
      echo.inputType === inputType ||
      (echo.inputType === "insertCompositionText" &&
        (inputType === "insertFromComposition" ||
          (inputType === "insertText" &&
            (this.editing?.editor === "secureField" ||
              (!!data && data === echo.compositionText)))))
    );
  }

  /**
   * Installed on every element that is not a plain `div`. An input or text
   * area edits locally and reports each committed value and caret move. While
   * an input method composes, nothing is reported; the composition commits
   * once when it ends. An anchor never fires the editing events.
   */
  private listenForNativeEditing(control: ActionableControl): void {
    const { element } = control;
    const input = element as HTMLInputElement;
    const editing = this.editing;
    let compositionEpoch: symbol | undefined;
    let previousValue = "";
    element.addEventListener("blur", () => {
      this.composing.delete(element);
      this.nativeEchoes.delete(element);
      this.dismissPreedit();
      previousValue = "";
      this.textSelections.delete(element);
      this.compositionCommits.delete(element);
      if (this.currentModel(control)?.role === "secureField") input.value = "";
    });
    element.addEventListener("beforeinput", (event) => {
      const model = this.currentModel(control);
      if (
        !editing?.negotiated ||
        !model?.actionTarget ||
        this.composing.has(element)
      )
        return;
      const before = event as InputEvent;
      if (
        this.isNativeEcho(element, before) ||
        editing.beforeInput(model.actionTarget, before)
      ) {
        if (before.cancelable) before.preventDefault();
        before.stopPropagation();
        this.suppressNativeEcho(element, before.inputType);
      }
    });
    for (const operation of ["copy", "cut", "paste"] as const) {
      element.addEventListener(operation, (event) => {
        event.stopPropagation();
        const model = this.currentModel(control);
        if (model?.role === "secureField" && operation !== "paste") {
          // A native preedit can still be present before the focus reply.
          event.preventDefault();
          return;
        }
        if (
          !editing?.negotiated ||
          !model?.actionTarget ||
          !editing.matches(model.actionTarget) ||
          !editing.editor ||
          !event.cancelable
        )
          return;
        event.preventDefault();
        this.reportNativeSelection(control);
        if (
          (operation === "paste"
            ? editing.clipboard.capturePaste(event)
            : editing.clipboard.consumedEvent(operation)) ||
          this.composing.has(element)
        )
          return;
        if (operation === "paste") {
          const text = event.clipboardData?.getData("text/plain");
          if (!text) return;
          if (editing.panelActive)
            editing.panelText(model.actionTarget, text, "paste");
          else editing.insert(model.actionTarget, text, "paste");
          this.suppressNativeEcho(element, "insertFromPaste");
        } else if (model.role !== "secureField" && !editing.panelActive) {
          editing.command(operation, model.actionTarget);
          if (operation === "cut")
            this.suppressNativeEcho(element, "deleteByCut");
        }
      });
    }
    element.addEventListener("contextmenu", (event) => {
      const model = this.currentModel(control);
      if (!event.cancelable || !model?.actionTarget || !editing?.negotiated)
        return;
      // An unpainted editor can use the native menu. Keep its event away
      // from the canvas, and never hand a password preedit to the menu.
      event.stopPropagation();
      if (
        model.role === "secureField" ||
        editing.command("menu", model.actionTarget)
      )
        event.preventDefault();
    });
    element.addEventListener("selectionchange", () =>
      this.reportNativeSelection(control),
    );
    element.addEventListener("compositionstart", () => {
      this.composing.add(element);
      this.nativeEchoes.delete(element);
      this.compositionCommits.delete(element);
      compositionEpoch = editing?.compositionEpoch(
        this.currentModel(control)?.actionTarget,
      );
      previousValue =
        this.currentModel(control)?.role === "secureField" ? "" : input.value;
    });
    element.addEventListener("compositionupdate", (event) => {
      const model = this.currentModel(control);
      if (
        this.composing.has(element) &&
        model?.role !== "secureField" &&
        editing?.matches(model?.actionTarget) &&
        editing.caret
      ) {
        this.showPreedit((event as CompositionEvent).data, editing.caret);
      }
    });
    element.addEventListener("compositionend", (event) => {
      if (!this.composing.delete(element)) return;
      this.dismissPreedit();
      const model = this.currentModel(control);
      if (!model) return;
      const text = (event as CompositionEvent).data;
      if (
        compositionEpoch !== editing?.compositionEpoch(model.actionTarget) ||
        (editing?.negotiated && !text)
      ) {
        // A new document or an outside edit superseded the native preedit.
        this.restoreNative(control);
      } else if (editing?.panelActive && model.actionTarget) {
        editing.panelText(model.actionTarget, text, "commit");
        this.restoreNative(control);
      } else if (
        text &&
        input.value === previousValue &&
        editing?.negotiated &&
        model.actionTarget
      ) {
        // Some engines apply the final value only after compositionend.
        editing.insert(model.actionTarget, text, "commit");
      } else {
        this.commitNativeValue(control, "commit");
      }
      previousValue = "";
      if (model.role !== "secureField")
        this.compositionCommits.set(element, input.value);
      this.suppressNativeEcho(
        element,
        "insertCompositionText",
        model.role === "secureField" ? undefined : text,
      );
    });
    element.addEventListener("input", (event) => {
      const { inputType, isComposing } = event as InputEvent;
      if (this.composing.has(element) || isComposing) return;
      const previous = this.compositionCommits.get(element);
      this.compositionCommits.delete(element);
      if (previous !== undefined && previous === input.value) {
        this.nativeEchoes.delete(element);
        return;
      }
      if (this.isNativeEcho(element, event as InputEvent)) {
        this.nativeEchoes.delete(element);
        if (editing?.negotiated) this.restoreNative(control);
        return;
      }
      const model = this.currentModel(control);
      if (
        model?.actionTarget &&
        editing?.panelInput(model.actionTarget, event as InputEvent)
      ) {
        this.restoreNative(control);
        return;
      }
      if (
        editing?.negotiated &&
        (inputType === "historyUndo" || inputType === "historyRedo")
      ) {
        if (model?.actionTarget)
          editing.command(
            inputType === "historyUndo" ? "undo" : "redo",
            model.actionTarget,
          );
        this.restoreNative(control);
        return;
      }
      this.commitNativeValue(
        control,
        inputType === "insertText"
          ? "insert"
          : inputType === "insertFromPaste" || inputType === "insertFromDrop"
            ? "paste"
            : "commit",
      );
    });
  }

  private restoreNative(control: ActionableControl): void {
    const model = this.currentModel(control);
    const input = control.element as HTMLInputElement;
    const mirror =
      this.editing?.projectedMirror(model?.actionTarget) ??
      documentMirror(model);
    if (!mirror) {
      input.value = "";
      return;
    }
    const native = nativeMirror(mirror);
    input.value = native.text;
    input.setSelectionRange(
      Math.min(native.anchor, native.head),
      Math.max(native.anchor, native.head),
      native.head < native.anchor ? "backward" : "forward",
    );
    this.textSelections.set(control.element, native);
  }

  private showPreedit(text: string, [x, y]: HostWireRect): void {
    if (!text || !this.metrics) {
      this.dismissPreedit();
      return;
    }
    const label = this.preedit ?? document.createElement("span");
    if (!this.preedit) {
      this.preedit = label;
      label.setAttribute("aria-hidden", "true");
      label.className = "webhost-scene__preedit";
      this.element.parentElement?.append(label);
    }
    const { cellWidth, cellHeight } = this.metrics;
    label.textContent = text;
    Object.assign(label.style, {
      position: "absolute",
      zIndex: "4",
      pointerEvents: "none",
      left: `${(this.element.offsetLeft || 0) + x * cellWidth}px`,
      top: `${(this.element.offsetTop || 0) + y * cellHeight}px`,
      lineHeight: `${cellHeight}px`,
      whiteSpace: "pre",
      color: "CanvasText",
      backgroundColor: "Canvas",
      textDecoration: "underline",
    });
  }

  private dismissPreedit(): void {
    this.preedit?.remove();
    this.preedit = undefined;
  }

  /**
   * Sends a native editor's value: a number for a slider or stepper, an edit
   * with its caret for a node that takes text edits, otherwise the whole text.
   */
  private commitNativeValue(
    control: ActionableControl,
    phase: "commit" | "paste" | "insert",
  ): void {
    const model = this.currentModel(control);
    if (!model) return;
    const input = control.element as HTMLInputElement;
    const value = input.value;
    if (model.role === "slider" || model.role === "stepper") {
      const number = Number(value);
      if (value !== "" && Number.isFinite(number))
        this.sendControlAction(control, {
          action: "setValue",
          value: { type: "number", value: number },
        });
    } else if (
      this.editing?.negotiated &&
      model.actionTarget &&
      (model.role === "textEditor" ||
        model.role === "textField" ||
        model.role === "secureField")
    ) {
      const selection = nativeTextSelection(input);
      this.editing.nativeEdit(model.actionTarget, selection, phase);
      if (model.role === "secureField") input.value = "";
      else this.textSelections.set(control.element, selection);
    } else if (model.actions?.includes("editText")) {
      const selection = nativeTextSelection(input);
      this.textSelections.set(control.element, selection);
      this.sendControlAction(control, { action: "editText", ...selection });
    } else {
      this.sendControlAction(control, {
        action: "setValue",
        value: { type: "text", value },
      });
    }
  }

  /** Sends a caret or selection move the user made in a focused native editor. */
  private reportNativeSelection(control: ActionableControl): void {
    const { element } = control;
    const model = this.currentModel(control);
    if (
      this.presenting ||
      this.composing.has(element) ||
      this.editing?.panelActive ||
      document.activeElement !== element ||
      !model?.actions?.includes("selectText")
    )
      return;
    const selection = nativeTextSelection(element as HTMLInputElement);
    const previous = this.textSelections.get(element);
    if (
      previous?.text === selection.text &&
      previous.anchor === selection.anchor &&
      previous.head === selection.head
    )
      return;
    this.textSelections.set(element, selection);
    if (this.editing?.negotiated && model.actionTarget)
      this.editing.nativeEdit(model.actionTarget, selection, "selection");
    else
      this.sendControlAction(control, { action: "selectText", ...selection });
  }

  private applyNodeAttributes(
    element: HTMLElement,
    node: PresentedAccessibilityNode,
    metrics: AccessibilityTreeMetrics,
    parent?: HostWireAccessibilityNode,
  ): void {
    element.dataset.accessibilityId = node.wireId;
    this.keysByElement.set(element, node.id);
    // Native traversal moves focus before the next key arrives. Waiting for a
    // Swift focus frame leaves rapid Tab+edit input aimed at the old control.
    element.tabIndex = this.isTabStop(node) ? 0 : -1;
    if (element.tagName === "A") {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noopener noreferrer");
      const destination =
        node.value?.type === "text" ? node.value.value : undefined;
      setOrRemoveAttribute(
        element,
        "href",
        node.isEnabled !== false ? safeLinkDestination(destination) : undefined,
      );
      element.style.pointerEvents = "auto";
    }

    if (node.isAccessibilityFocused)
      element.dataset.accessibilityFocused = "true";
    else delete element.dataset.accessibilityFocused;
    const properties = node.properties;
    const role =
      node.role === "alert" && properties?.modal
        ? { role: "alertdialog" }
        : roleMapping(node.role);
    if (properties?.headingLevel !== undefined) {
      role.role = "heading";
      role.level = properties.headingLevel;
    } else if (role.role !== "heading" && properties?.textKind !== undefined) {
      role.role =
        properties.textKind === "plain"
          ? "generic"
          : properties.textKind === "quotation"
            ? "blockquote"
            : properties.textKind;
    }
    // A password input must retain its native secure-field semantics.
    setOrRemoveAttribute(
      element,
      "role",
      node.role === "secureField" && element.tagName === "INPUT"
        ? undefined
        : role.role,
    );
    setOrRemoveAttribute(
      element,
      "aria-level",
      role.level !== undefined
        ? String(role.level)
        : properties?.level?.toString(),
    );
    const structuredText =
      properties?.textKind !== undefined || role.role === "heading";
    setOrRemoveAttribute(
      element,
      "aria-label",
      structuredText ? undefined : node.label || undefined,
    );
    // Reuse the element across updates without disturbing hierarchy or focus.
    const text = this.readingText.get(element);
    element.style.userSelect = structuredText ? "text" : "";
    element.style.setProperty(
      "-webkit-user-select",
      structuredText ? "text" : "",
    );
    if (structuredText) {
      if (text) {
        if (text.data !== (node.label ?? "")) text.data = node.label ?? "";
      } else {
        const content = document.createTextNode(node.label ?? "");
        this.readingText.set(element, content);
        element.prepend(content);
      }
    } else if (text) {
      text.remove();
      this.readingText.delete(element);
    }
    setOrRemoveAttribute(
      element,
      "aria-description",
      [
        !supportsValueText(node.role) && node.role !== "secureField"
          ? properties?.valueDescription
          : undefined,
        properties?.description ?? node.hint,
      ]
        .filter(Boolean)
        .join("; ") || undefined,
    );
    setOrRemoveAttribute(element, "lang", properties?.language);
    setOrRemoveAttribute(element, "aria-haspopup", properties?.popup);
    setOrRemoveAttribute(element, "aria-modal", properties?.modal?.toString());
    setOrRemoveAttribute(element, "aria-live", node.liveRegion || undefined);
    if (node.isFocused) {
      element.dataset.focused = "true";
    } else {
      delete element.dataset.focused;
    }

    setOrRemoveAttribute(
      element,
      "aria-disabled",
      node.isEnabled === false ? "true" : undefined,
    );
    setOrRemoveAttribute(
      element,
      "aria-pressed",
      node.role === "button" &&
        properties?.expanded === undefined &&
        node.value?.type === "boolean"
        ? String(node.value.value)
        : undefined,
    );
    setOrRemoveAttribute(
      element,
      "aria-checked",
      ["toggle", "custom(menuitemcheckbox)"].includes(node.role) &&
        node.value?.type === "boolean"
        ? String(node.value.value)
        : undefined,
    );
    setOrRemoveAttribute(
      element,
      "aria-expanded",
      properties?.expanded !== undefined
        ? String(properties.expanded)
        : node.role === "disclosureGroup" && node.value?.type === "boolean"
          ? String(node.value.value)
          : undefined,
    );
    setOrRemoveAttribute(
      element,
      "aria-valuenow",
      node.value?.type === "number" ? String(node.value.value) : undefined,
    );
    setOrRemoveAttribute(
      element,
      "aria-valuemin",
      node.valueMin === undefined ? undefined : String(node.valueMin),
    );
    setOrRemoveAttribute(
      element,
      "aria-valuemax",
      node.valueMax === undefined ? undefined : String(node.valueMax),
    );
    setOrRemoveAttribute(
      element,
      "aria-selected",
      properties?.selected?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-required",
      properties?.required?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-invalid",
      properties?.invalid?.toString(),
    );
    setOrRemoveAttribute(element, "aria-busy", properties?.busy?.toString());
    setOrRemoveAttribute(
      element,
      "aria-readonly",
      properties?.readOnly?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-valuetext",
      !supportsValueText(node.role) || node.selection
        ? undefined
        : properties?.valueDescription?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-posinset",
      properties?.positionInSet?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-setsize",
      properties?.setSize?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-rowindex",
      properties?.rowIndex?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-colindex",
      properties?.columnIndex?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-rowcount",
      properties?.rowCount?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-colcount",
      properties?.columnCount?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-rowspan",
      properties?.rowSpan?.toString(),
    );
    setOrRemoveAttribute(
      element,
      "aria-colspan",
      properties?.columnSpan?.toString(),
    );
    setOrRemoveAttribute(element, "aria-sort", properties?.sort?.toString());
    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
      const input = element as HTMLInputElement | HTMLTextAreaElement;
      if (element.tagName === "INPUT") {
        (input as HTMLInputElement).type =
          node.role === "secureField"
            ? "password"
            : node.role === "slider"
              ? "range"
              : node.role === "stepper"
                ? "number"
                : "text";
      }
      input.disabled = node.isEnabled === false;
      // The focused panel needs a native IME even on a selectable-only
      // document. Its events go exclusively to the panel and the document's
      // aria-readonly state remains available to assistive clients.
      input.readOnly =
        properties?.readOnly === true &&
        !(this.editing?.panelActive && this.editing.matches(node.actionTarget));
      input.required = properties?.required === true;
      setOrRemoveAttribute(
        element,
        "min",
        node.valueMin === undefined ? undefined : String(node.valueMin),
      );
      setOrRemoveAttribute(
        element,
        "max",
        node.valueMax === undefined ? undefined : String(node.valueMax),
      );
      setOrRemoveAttribute(
        element,
        "step",
        node.valueStep === undefined ? undefined : String(node.valueStep),
      );
      const sourceMirror =
        this.editing?.negotiated &&
        (node.role === "textField" || node.role === "textEditor")
          ? documentMirror(node)
          : undefined;
      const native = sourceMirror && nativeMirror(sourceMirror);
      const value =
        native?.text ?? (node.value ? String(node.value.value) : "");
      const pending = this.pendingValues.get(node.id);
      if (
        !this.composing.has(element) &&
        !this.editing?.preservesNativeValue(node.actionTarget) &&
        (pending === undefined || !this.requests.has(pending))
      ) {
        this.pendingValues.delete(node.id);
        const previous = nativeTextSelection(input);
        if (node.role !== "secureField" && input.value !== value) {
          // A new authoritative string invalidates any selection in the old one.
          this.pendingTextRanges.delete(element);
          this.compositionCommits.delete(element);
          input.value = value;
        }
        const range = this.pendingTextRanges.get(element);
        if (
          input.selectionStart !== null &&
          (range === undefined || !this.requests.has(range))
        ) {
          this.pendingTextRanges.delete(element);
          const [anchor, head] = native
            ? [native.anchor, native.head]
            : (node.textSelection ?? [previous.anchor, previous.head]);
          const boundedAnchor = Math.min(anchor, input.value.length);
          const boundedHead = Math.min(head, input.value.length);
          if (
            input.selectionStart !== Math.min(boundedAnchor, boundedHead) ||
            input.selectionEnd !== Math.max(boundedAnchor, boundedHead) ||
            (boundedAnchor !== boundedHead &&
              input.selectionDirection !==
                (boundedHead < boundedAnchor ? "backward" : "forward"))
          ) {
            input.setSelectionRange(
              Math.min(boundedAnchor, boundedHead),
              Math.max(boundedAnchor, boundedHead),
              boundedHead < boundedAnchor ? "backward" : "forward",
            );
          }
          if (node.role !== "secureField")
            this.textSelections.set(element, nativeTextSelection(input));
        }
      }
    }

    if (node.selection) {
      const pending = this.pendingValues.get(node.id);
      const synchronizeValue =
        pending === undefined || !this.requests.has(pending);
      if (synchronizeValue) this.pendingValues.delete(node.id);
      presentSelection(
        element,
        node,
        synchronizeValue,
        this.isTabStop(node) && !!node.actions?.includes("setValue"),
      );
    }

    const [x, y, width, height] = node.rect;
    const [parentX, parentY] = parent?.rect ?? [0, 0];
    // Wire rectangles are scene-relative; positioned DOM children are
    // parent-relative. Hidden/missing parents reparent to the scene root.
    element.style.position = "absolute";
    element.style.left = `${(x - parentX) * metrics.cellWidth}px`;
    element.style.top = `${(y - parentY) * metrics.cellHeight}px`;
    element.style.width = `${Math.max(1, width) * metrics.cellWidth}px`;
    element.style.height = `${Math.max(1, height) * metrics.cellHeight}px`;
    // Native input defaults otherwise enlarge or offset the advertised box.
    element.style.boxSizing = "border-box";
    element.style.margin = "0";
    element.style.padding = "0";
    element.style.border = "0";
    element.style.minWidth = "0";
    element.style.minHeight = "0";
  }

  private applyRelationships(
    element: HTMLElement,
    node: HostWireAccessibilityNode,
    elements: Map<string, HTMLElement>,
  ): void {
    const properties = node.properties;
    const references = (ids: string[] | undefined): string | undefined => {
      const resolved = [...new Set(ids ?? [])]
        .filter((id) => id !== node.id && elements.has(id))
        .map((id) => elements.get(id)!.id);
      return resolved.length ? resolved.join(" ") : undefined;
    };
    setOrRemoveAttribute(
      element,
      "aria-labelledby",
      references(properties?.labelledBy),
    );
    setOrRemoveAttribute(
      element,
      "aria-describedby",
      references(properties?.describedBy),
    );
    setOrRemoveAttribute(
      element,
      "aria-errormessage",
      references(properties?.errorMessage),
    );
    setOrRemoveAttribute(
      element,
      "aria-controls",
      references(properties?.controls),
    );
    setOrRemoveAttribute(element, "aria-owns", references(properties?.owns));
    setOrRemoveAttribute(
      element,
      "aria-flowto",
      references(properties?.flowTo),
    );
    setOrRemoveAttribute(
      element,
      "aria-activedescendant",
      references(
        properties?.activeDescendant === undefined
          ? undefined
          : [properties.activeDescendant],
      ),
    );
  }

  private announceLiveRegionChanges(
    nodes: HostWireAccessibilityNode[],
    announcements: HostWireAccessibilityAnnouncement[],
  ): void {
    const candidates = nodes.filter(
      (node) => node.liveRegion && node.liveRegion !== "off" && node.label,
    );
    const currentLabelsById = new Map(
      candidates.map((node) => [node.id, node.label ?? ""]),
    );
    const imperativeAssertive = announcements.filter(
      (announcement) => announcement.politeness === "assertive",
    );
    const imperativePolite = announcements.filter(
      (announcement) => announcement.politeness === "polite",
    );

    if (!this.hasLiveRegionBaseline) {
      this.previousLabelsById = currentLabelsById;
      this.hasLiveRegionBaseline = true;
      this.publishAnnouncements([], imperativeAssertive, [], imperativePolite);
      return;
    }

    const changed = candidates.filter((node) => {
      const previous = this.previousLabelsById.get(node.id);
      return previous !== undefined && previous !== node.label;
    });
    this.previousLabelsById = currentLabelsById;

    const assertive = changed.filter((node) => node.liveRegion === "assertive");
    const polite = changed.filter((node) => node.liveRegion === "polite");
    this.publishAnnouncements(
      assertive,
      imperativeAssertive,
      polite,
      imperativePolite,
    );
  }

  private publishAnnouncements(
    assertive: HostWireAccessibilityNode[],
    imperativeAssertive: HostWireAccessibilityAnnouncement[],
    polite: HostWireAccessibilityNode[],
    imperativePolite: HostWireAccessibilityAnnouncement[],
  ): void {
    const ordered = [
      ...assertive,
      ...imperativeAssertive,
      ...polite,
      ...imperativePolite,
    ];
    if (ordered.length === 0) {
      return;
    }

    const politeness =
      assertive.length > 0 || imperativeAssertive.length > 0
        ? "assertive"
        : "polite";
    this.announcerElement.setAttribute("aria-live", politeness);
    const message = ordered
      .map((entry) => {
        if ("message" in entry) {
          return entry.message;
        }
        return entry.label ?? "";
      })
      .join("\n");
    if (!message.trim()) {
      this.announcerElement.replaceChildren();
      return;
    }
    // Firefox exposes a labeled span as an image but Orca skips that live
    // update. A native alt is spoken and adds no searchable or copyable text
    // node. Leave src unset and replace the child even for repeated messages.
    const content = document.createElement("img");
    content.setAttribute("alt", message);
    content.setAttribute("aria-label", message);
    this.announcerElement.replaceChildren(content);
  }
}

/**
 * Whether a node in its current state takes `action` from its element.
 * Assistive focus may rest on a disabled or read-only node, and a read-only
 * node still takes keyboard focus and text selection.
 */
function acceptsAction(
  node: HostWireAccessibilityNode,
  action: HostWireAccessibilityAction["action"],
): boolean {
  const semanticFocus =
    action === "accessibilityFocus" || action === "accessibilityBlur";
  if (node.isEnabled === false && !semanticFocus) return false;
  if (
    node.properties?.readOnly === true &&
    action !== "focus" &&
    action !== "selectText" &&
    !semanticFocus
  )
    return false;
  return !!node.actions?.includes(action);
}

/**
 * The action a key asks of a control: a step, an end of its range, or its
 * activation. The three kinds answer to different keys, so at most one applies.
 */
function requestForKey(
  node: HostWireAccessibilityNode,
  tag: string,
  key: string,
): HostWireAccessibilityAction | undefined {
  return (
    stepRequest(node, key) ??
    rangeEndRequest(node, key) ??
    activationRequest(tag, key)
  );
}

/** Right and Up increment a node that takes increments; Left and Down decrement. */
function stepRequest(
  node: HostWireAccessibilityNode,
  key: string,
): HostWireAccessibilityAction | undefined {
  if (
    node.actions?.includes("increment") &&
    ["ArrowRight", "ArrowUp"].includes(key)
  )
    return { action: "increment" };
  if (
    node.actions?.includes("decrement") &&
    ["ArrowLeft", "ArrowDown"].includes(key)
  )
    return { action: "decrement" };
  return undefined;
}

/** Home and End set a slider or stepper to the end of its range, when it has one. */
function rangeEndRequest(
  node: HostWireAccessibilityNode,
  key: string,
): HostWireAccessibilityAction | undefined {
  if (node.role !== "slider" && node.role !== "stepper") return undefined;
  if (key !== "Home" && key !== "End") return undefined;
  const value = key === "Home" ? node.valueMin : node.valueMax;
  return value === undefined
    ? undefined
    : { action: "setValue", value: { type: "number", value } };
}

/** Enter and Space activate a control that has no native element. */
function activationRequest(
  tag: string,
  key: string,
): HostWireAccessibilityAction | undefined {
  return tag === "div" && (key === "Enter" || key === " ")
    ? { action: "activate" }
    : undefined;
}

/**
 * The index a roving key moves to among `count` peers from `index`. Home and
 * End pick the ends; `backwardKey` steps back and any other key forward,
 * wrapping around.
 */
function rovingIndex(
  count: number,
  index: number,
  key: string,
  backwardKey: string,
): number {
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return (index + (key === backwardKey ? -1 : 1) + count) % count;
}

/** Keeps pointer events on a native control out of the surface's pointer route. */
function keepPointerEventsLocal(element: HTMLElement): void {
  for (const type of ["pointerdown", "pointerup", "pointermove"])
    element.addEventListener(type, (event) => event.stopPropagation());
}

function supportsValueText(role: string): boolean {
  return ["slider", "stepper", "progressBar", "scrollBar", "meter"].includes(
    role,
  );
}

function safeLinkDestination(
  destination: string | undefined,
): string | undefined {
  if (!destination) return undefined;
  try {
    const url = new URL(destination);
    return ["http:", "https:", "mailto:", "tel:"].includes(url.protocol)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function setOrRemoveAttribute(
  element: HTMLElement,
  name: string,
  value: string | undefined,
): void {
  if (value === undefined) {
    element.removeAttribute(name);
    return;
  }
  element.setAttribute(name, value);
}

function applyScreenReaderOnlyStyle(element: HTMLElement): void {
  element.style.position = "absolute";
  element.style.left = "0";
  element.style.top = "0";
  element.style.width = "1px";
  element.style.height = "1px";
  element.style.overflow = "hidden";
  element.style.clipPath = "inset(50%)";
  element.style.whiteSpace = "nowrap";
  // Firefox otherwise includes an image's alternative text in Select All.
  element.style.userSelect = "none";
}

function roleMapping(role: string): RoleMapping {
  const heading = /^heading\(level: ([0-9]+)\)$/.exec(role);
  if (heading) {
    return {
      role: "heading",
      level: Math.max(1, Math.min(6, Number(heading[1]))),
    };
  }

  const custom = /^custom\((.+)\)$/.exec(role);
  if (custom) {
    return { role: custom[1] };
  }

  switch (role) {
    case "alert":
    case "button":
    case "cell":
    case "checkbox":
    case "grid":
    case "group":
    case "link":
    case "list":
    case "menu":
    case "region":
    case "separator":
    case "slider":
    case "status":
    case "tab":
    case "table":
    case "timer":
      return { role };
    case "columnHeader":
      return { role: "columnheader" };
    case "confirmationDialog":
    case "popover":
    case "sheet":
      return { role: "dialog" };
    case "disclosureGroup":
    case "scrollView":
    case "scrollViewWithIndicators":
    case "section":
      return { role: "region" };
    case "image":
      return { role: "img" };
    case "menuItem":
      return { role: "menuitem" };
    case "picker":
      return { role: "combobox" };
    case "progressBar":
      return { role: "progressbar" };
    case "rowHeader":
      return { role: "rowheader" };
    case "secureField":
    case "textEditor":
    case "textField":
      return { role: "textbox" };
    case "stepper":
      return { role: "spinbutton" };
    case "tabPanel":
      return { role: "tabpanel" };
    case "tableRow":
      return { role: "row" };
    case "tabView":
      return { role: "tablist" };
    case "toggle":
      return { role: "checkbox" };
    default:
      return { role: "group" };
  }
}

const presentationKeySeparator = "\u001F";

/**
 * Gives each node of a frame a key unique in that frame, and resolves the
 * frame's id references to keys (STUI-1259). Wire ids are occurrence-free, so
 * duplicate siblings share one. A control is keyed by its id and its own
 * opaque action target, so its key does not depend on whether a duplicate
 * sibling is present; a key that still repeats (duplicate static text, or
 * nodes sharing a target) takes an occurrence ordinal in frame order. A
 * `parentId` names the nearest preceding node with that id (the tree is in
 * pre-order); a relationship id resolves only when one node has it, as the
 * runtime removes ambiguous targets. A missing parent mounts at the root.
 */
function presentationNodes(
  nodes: readonly HostWireAccessibilityNode[],
): PresentedAccessibilityNode[] {
  const used = new Set<string>();
  const keysByWireId = new Map<string, string[]>();
  const keys = nodes.map((node) => {
    const base =
      node.actionTarget === undefined
        ? node.id
        : `${node.id}${presentationKeySeparator}${node.actionTarget}`;
    let key = base;
    for (let occurrence = 1; used.has(key); occurrence++)
      key = `${base}${presentationKeySeparator}#${occurrence}`;
    used.add(key);
    const group = keysByWireId.get(node.id);
    if (group) group.push(key);
    else keysByWireId.set(node.id, [key]);
    return key;
  });
  const unique = (id: string) => {
    const group = keysByWireId.get(id);
    return group?.length === 1 ? group[0] : group ? undefined : id;
  };
  const references = (ids: string[] | undefined) =>
    ids?.flatMap((id) => unique(id) ?? []);
  const parents = accessibilityParentIndices(nodes);
  return nodes.map((node, index) => {
    const key = keys[index] ?? node.id;
    const parent = parents[index];
    const parentId = parent === undefined ? undefined : keys[parent];
    const properties = node.properties && {
      ...node.properties,
      labelledBy: references(node.properties.labelledBy),
      describedBy: references(node.properties.describedBy),
      errorMessage: references(node.properties.errorMessage),
      controls: references(node.properties.controls),
      owns: references(node.properties.owns),
      flowTo: references(node.properties.flowTo),
      activeDescendant:
        node.properties.activeDescendant === undefined
          ? undefined
          : unique(node.properties.activeDescendant),
    };
    return { ...node, id: key, parentId, properties, wireId: node.id };
  });
}

function stableDOMId(id: string): string {
  return Array.from(id, (character) =>
    character.codePointAt(0)!.toString(16),
  ).join("-");
}

function nativeTextSelection(input: HTMLInputElement | HTMLTextAreaElement): {
  text: string;
  anchor: number;
  head: number;
} {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  return {
    text: input.value,
    anchor: input.selectionDirection === "backward" ? end : start,
    head: input.selectionDirection === "backward" ? start : end,
  };
}
