/**
 * The DSH client plugin API this plugin calls, declared by hand.
 *
 * DSH ships its own packages (`@deepseek-ai/dsh-client-ui-sidebar-right@0.2.3-alpha.2`
 * and friends) inside the app bundle, not on npm, so there are no published types to
 * import. Every shape below mirrors a call this plugin already makes and that works
 * in the running app; the official call sites use the same functions. When the Host
 * API changes, the plugin fails at runtime first, then this file is what gets fixed.
 */

/** What `ctx.effect` accepts: a starter that returns its own cleanup. */
export type EffectCleanup = () => void
export type EffectCallback = () => EffectCleanup | void

/** One right-hand sidebar tab type. */
export interface SidebarRightTabRegistration {
  /** Stable id; the body seat is registered under the same `kind`. */
  readonly id: string
  readonly kind: string
  readonly priority?: string
  readonly keepMounted?: boolean
  readonly title?: () => string
  /** Entries for the sidebar guide (the "+" list a person picks from). */
  readonly guide?: readonly SidebarGuideEntry[]
}

export interface SidebarGuideEntry {
  readonly id: string
  readonly order?: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: () => unknown
}

export interface SidebarRightTabs {
  register(registration: SidebarRightTabRegistration): EffectCleanup
}

/** The keyed seat a tab body mounts into. */
export interface SlotRegistration {
  readonly name: string
  readonly key?: string
  readonly id?: string
  readonly order?: number
  readonly label?: string | (() => string)
  readonly inject?: () => object
}

export interface Slots {
  inject(seat: string, start: () => EffectCleanup): EffectCleanup
  register(registration: SlotRegistration, component: unknown): EffectCleanup
}

interface TokenSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

export interface QuoteSummary {
  readonly label: string
  readonly title: string
  readonly detail?: string
  readonly body: string
}

export interface InputActions {
  captureInsertion?(): TokenSpan
  insertText?(text: string, span: TokenSpan): boolean
  insertQuote(text: string, summary?: QuoteSummary): boolean
}

export interface InputState {
  readonly draft: string
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
}

export interface UserTextRule<Data = unknown> {
  readonly id: string
  readonly order: number
  match(text: string, from: number): {
    readonly id: string
    readonly start: number
    readonly end: number
    readonly data: Data
  } | undefined
}

export interface NativeTabInfo {
  readonly tab: {
    readonly signal: AbortSignal
    readonly visible: boolean
    readonly navigation: { readonly params: unknown; readonly revision: number }
    readonly actions: {
      openTab(kind: string, options: PenxPageOptions & { readonly replaceTab?: boolean }): void
      close(): void
    }
  }
}

interface PenxPageOptions {
  readonly params: { readonly file: string }
  readonly revealIfOpened: true
}

export interface ObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): EffectCleanup
}

export interface SidebarRight {
  readonly mounted: ObservableSnapshot<string | undefined>
  readonly openTabs?: ObservableSnapshot<readonly {
    readonly sessionId: string; readonly tabId: string; readonly kind: string
  }[]>
  openTab(kind: string, options: PenxPageOptions & { readonly replaceTab?: string }): void
}

export interface DocumentPreviews {
  register(definition: {
    readonly id: string
    readonly extensions: readonly string[]
    readonly title: () => string
    readonly loading: 'renderer'
  }): EffectCleanup
}

export interface DocumentBodyProps {
  readonly sessionId: string
  readonly resourceAddress: string
  readonly useTabInfo: () => NativeTabInfo
  readonly useResource: (address: string) => {
    readonly value?: { readonly absolutePath: string }
    readonly failure?: unknown
  }
  readonly openInPenx: (sessionId: string, tab: NativeTabInfo['tab'], file: string) => boolean
}

export interface PenxTitleProps {
  readonly useTabInfo?: () => NativeTabInfo
  readonly usePenxTitles?: <T>(select: (titles: ReadonlyMap<AbortSignal, string>) => T) => T
}

export interface Layout {
  readonly panelInfo: ObservableSnapshot<{ readonly activePanelId: string | null }>
  selectPanel(panelId: string | null): void
}

export interface SessionRetention {
  readonly retainedBy: Readonly<Record<string, number | undefined>>
}

interface SessionScope {
  get(service: 'conversation'): {
    readonly input: { for(scope: SessionScope): Pick<InputActions, 'insertQuote'> }
  } | undefined
}

export interface Sessions {
  scope(sessionId: string): SessionScope | undefined
  retainInfo(sessionId: string): ObservableSnapshot<SessionRetention>
}

export interface MainPanelProps {
  readonly usePanelInfo: <T>(select: (state: { readonly activePanelId: string | null }) => T) => T
  readonly useSessions: <T>(select: (state: {
    readonly byId: Readonly<Record<string, SessionRetention & { readonly id: string }>>
  }) => T) => T
}

/** The client-side plugin context slice. */
export interface ClientContext {
  get(service: 'slots'): Slots | undefined
  get(service: 'locale'): LocaleService | undefined
  get(service: 'sidebarRightTabs'): SidebarRightTabs | undefined
  get(service: 'sidebarRight'): SidebarRight | undefined
  get(service: 'documentPreviews'): DocumentPreviews | undefined
  get(service: 'layout'): Layout | undefined
  get(service: 'sessions'): Sessions | undefined
  get(service: 'uiConversation'): { readonly userText: { register(rule: UserTextRule): EffectCleanup } } | undefined
  inject?(services: readonly string[], apply: (scope: ClientContext) => void): void
  effect(callback: EffectCallback, label?: string): void
}

/** The client locale registry this plugin routes its visible text through. */
export interface LocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): (key: string) => string
}

/** Props DSH hands a tab body. */
export interface TabBodyProps {
  readonly sessionId?: string
  readonly useInput?: <T>(selector: (input: InputState) => T) => T | undefined
  readonly inputActions?: InputActions
  readonly selectionContext?: ReturnType<typeof import('./selection/client').createSelectionContext>
  readonly useTabInfo?: () => NativeTabInfo
  readonly reportTitle?: (signal: AbortSignal, title: string | null) => void
}
