import { parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5'
import { isObject, type JsonObject } from '../mcp-document'
import type { BundledFont } from './fonts'
import { nodeChildren } from './html/geometry'
import type { ProjectedSelection } from './html/portable'

type ControlElement = 'a' | 'button' | 'input' | 'textarea' | 'select'
type NativeControl = HTMLAnchorElement | HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
interface ControlOption { label: string; value: string; disabled?: boolean; selected?: boolean }
interface Control {
  element: ControlElement
  type?: string
  label?: string
  disabled?: boolean
  checked?: boolean
  placeholder?: string
  options?: ControlOption[]
}
type Handler = (event: Event, node: NativeControl) => void
interface Binding extends Partial<Control> {
  text?: string
  value?: string
  href?: string | null
  target?: '_blank' | '_self' | null
  onClick?: Handler
  onInput?: Handler
  onChange?: Handler
}
interface MountOptions {
  bindings?: Record<string, Binding>
  width?: string | number
  height?: string | number
  overflow?: 'visible' | 'hidden' | 'clip' | 'auto' | 'scroll'
}
interface ComponentData {
  markup: string
  stylesheet: URL
  assets: ReadonlyMap<string, URL>
  styleAssets?: string[]
  fonts?: { path: string; family: string; style: string; weight: string; display: string; unicodeRange?: string }[]
  controls: [id: string, control: Control, defaultValue?: string][]
}

const inputTypes = ['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local',
  'time', 'month', 'week', 'color', 'range', 'checkbox', 'radio', 'button', 'submit', 'reset']
const buttonTypes = ['button', 'submit', 'reset']
const controlElements = ['a', 'button', 'input', 'textarea', 'select']
const editableInputTypes = new Set(['text', 'search', 'url', 'number'])

function controlMetadata(raw: unknown): Control | undefined {
  if (!isObject(raw) || typeof raw.element !== 'string' || !controlElements.includes(raw.element)) return
  const control: Control = { element: raw.element as ControlElement }
  const types = control.element === 'button' ? buttonTypes : control.element === 'input' ? inputTypes : []
  if (typeof raw.type === 'string' && types.includes(raw.type)) control.type = raw.type
  for (const key of ['label', 'placeholder'] as const) {
    if (typeof raw[key] === 'string') control[key] = raw[key]
  }
  for (const key of ['disabled', 'checked'] as const) {
    if (typeof raw[key] === 'boolean') control[key] = raw[key]
  }
  if (control.element === 'select' && Array.isArray(raw.options)) {
    control.options = raw.options.filter(isObject).flatMap(option => {
      if (typeof option.label !== 'string' || typeof option.value !== 'string') return []
      return [{ label: option.label, value: option.value, disabled: option.disabled === true, selected: option.selected === true }]
    })
  }
  return control
}

function savedFieldValue(node: JsonObject, control: Control, metadata: unknown) {
  if (control.element !== 'textarea' && (control.element !== 'input' || !editableInputTypes.has(control.type ?? 'text'))) return
  const caption = nodeChildren(node).find(child => child.type === 'text' && child.name === 'Control text')
  if (typeof caption?.content !== 'string') return
  const source = isObject(metadata) ? metadata.contentSource : undefined
  if (source === 'value') return caption.content
  // Earlier captures did not record whether their visible text was a placeholder.
  if (source === undefined && caption.content.trim() !== (control.placeholder ?? '').trim()) return caption.content
}

const componentCss = `:host { display: block; }
:host([data-penx-fill-height]), :host([data-penx-fill-height]) .penx-stage { height: 100%; }
.penx-stage {
  all: initial;
  display: block;
  position: relative;
  direction: ltr;
  --penx-root-width: initial;
  --penx-root-height: initial;
  --penx-root-overflow: initial;
}
.penx-stage *, .penx-stage *::before, .penx-stage *::after { box-sizing: border-box; }
[data-pen-control-host] { isolation: isolate; }
[data-pen-native-control] {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  z-index: 1;
  background: transparent;
  border: 0;
  margin: 0;
  padding: 0;
  color: inherit;
  font: inherit;
  text-align: inherit;
}
button[data-pen-native-control]:enabled, a[data-pen-native-control][href] { cursor: pointer; }
a[data-pen-native-control]:not([href]) { pointer-events: none; }
[data-pen-native-control]:focus-visible { outline: 2px solid Highlight; outline-offset: -2px; }
textarea[data-pen-native-control] { resize: none; }
[data-pen-control-host] > [data-pen-control-text] { visibility: hidden; }
`

function sizing(node: JsonObject, parent: JsonObject | undefined, isNative: boolean, warnings: Set<string>, id: string) {
  const rules: string[] = []
  const mainAxis = parent?.layout === 'vertical' ? 'height' : 'width'
  const inFlow = parent?.type === 'frame' && parent.layout !== 'none' && node.layoutPosition !== 'absolute'
  const axes = ['width', 'height'] as const
  const isFill = (size: unknown) => typeof size === 'string' && /^fill_container(?:\(|$)/u.test(size)
  for (const axis of axes) {
    const size = node[axis]
    let value: string | undefined
    if (isFill(size)) {
      if (inFlow && axis === mainAxis) {
        rules.push('flex: 1 1 0px', `min-${axis}: 0`, `max-${axis}: none`)
        value = 'auto'
      } else if (inFlow) {
        rules.push('align-self: stretch', `min-${axis}: 0`, `max-${axis}: none`)
        value = 'auto'
      } else {
        const fallback = /^fill_container\(([^)]+)\)$/u.exec(String(size))?.[1]
        value = parent && fallback && Number.isFinite(Number(fallback)) ? `${Number(fallback)}px` : '100%'
        if (parent && value === '100%') warnings.add(`The ${axis} of ${id} uses its CSS containing block because it fills outside flex layout.`)
        if (!parent && axis === 'height') warnings.add(`The fill-container height of ${id} needs a definite host height or a mount height.`)
      }
    } else if (typeof size === 'string' && /^fit_content(?:\(|$)/u.test(size) && node.type === 'frame' && node.layout !== 'none') {
      const hasFlow = nodeChildren(node).some(child => child.layoutPosition !== 'absolute')
      const fallback = /^fit_content\(([^)]+)\)$/u.exec(size)?.[1]
      value = !hasFlow && fallback && Number.isFinite(Number(fallback)) ? `${Number(fallback)}px` : 'fit-content'
      const flow = nodeChildren(node).filter(child => child.layoutPosition !== 'absolute')
      if (flow.length && flow.every(child => isFill(child[axis]))) warnings.add(`The ${axis} of ${id} depends on fill-container children. Set a definite size if content collapses.`)
    }
    if (!parent) {
      if (typeof size === 'number' && (node.type !== 'text' || node.textGrowth && node.textGrowth !== 'auto')) value = `${size}px`
      if (!value && !isNative && axis === 'width' && node.type !== 'group') value = 'fit-content'
      if (value) rules.push(`${axis}: var(--penx-root-${axis}, ${value})`)
    } else if (value) rules.push(`${axis}: ${value}`)
  }
  if (!isNative && inFlow && !isFill(node[mainAxis])) rules.push('flex-shrink: 0')
  if (!parent) rules.push(`overflow: var(--penx-root-overflow, ${node.clip ? 'hidden' : 'visible'})`)
  return rules
}

/** This function is embedded in the browser module after TypeScript transpilation.
 * Keep its dependencies in the function or pass them explicitly through data. */
function mountComponent(target: Element | ShadowRoot, options: MountOptions, data: ComponentData,
  inputTypes: string[], buttonTypes: string[], controlElements: string[], managed = false) {
  const document = target.ownerDocument
  // Font faces must live in the document tree, so register the bundled files once per host page.
  if (data.fonts?.length) {
    const faces = data.fonts.map(font => ({ ...font, href: new URL(font.path, data.stylesheet).href }))
    const key = faces.map(font => font.href).join('\n')
    const host = document.head ?? document.documentElement
    const existing = [...host.querySelectorAll('style[data-penx-fonts]')].find(node => (node as HTMLElement).dataset.penxFonts === key)
    if (!existing) {
      const style = document.createElement('style')
      style.setAttribute('data-penx-fonts', key)
      style.textContent = faces.map(font => `@font-face{font-family:${JSON.stringify(font.family)};font-style:${font.style};`
        + `font-weight:${font.weight};font-display:${font.display};src:url(${JSON.stringify(font.href)}) format('woff2');`
        + `${font.unicodeRange ? `unicode-range:${font.unicodeRange};` : ''}}`).join('\n')
      host.append(style)
    }
  }
  const element = document.createElement('penx-component')
  const shadow = element.attachShadow({ mode: 'open' })
  const stage = document.createElement('div')
  stage.className = 'penx-stage'
  stage.style.visibility = 'hidden'
  data.styleAssets?.forEach((path, index) => stage.style.setProperty(`--penx-asset-${index}`, `url(${JSON.stringify(data.assets.get(path)!.href)})`))
  const template = document.createElement('template')
  template.innerHTML = data.markup
  const content = template.content.cloneNode(true) as DocumentFragment
  for (const image of content.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src')!
    const url = data.assets.get(src)
    if (url) image.setAttribute('src', url.href)
  }
  stage.append(content)
  const designs = new Map(Array.from(stage.querySelectorAll<HTMLElement>('[data-pen-node-id]'), node => [node.dataset.penNodeId!, node]))
  const root = stage.querySelector<HTMLElement>('[data-pen-component-root]')!
  const controls = new Map<string, NativeControl>()
  const bindings = new Map<string, Binding>()
  const originalText = new Map<string, Node[]>()
  const events = new AbortController()
  const handlers = [['click', 'onClick'], ['input', 'onInput'], ['change', 'onChange']] as const
  let disposed = false

  function design(id: string) {
    const node = designs.get(id)
    if (!node) throw new RangeError(`Unknown PenX node ID: ${id}`)
    return node
  }

  function createControl(id: string, config: Binding & { element: ControlElement }) {
    const node = design(id)
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || node.matches('img, br')) {
      throw new Error(`Give control ${id} its own Pen frame to contain the native element.`)
    }
    if (node.closest('[data-pen-control-host]') || node.querySelector('[data-pen-control-host]')) {
      throw new Error(`Native controls cannot be nested (${id}). Bind actions to separate Pen layers.`)
    }
    node.setAttribute('data-pen-control-host', '')
    const control = document.createElement(config.element)
    const isInput = config.element === 'input'
    const isButton = config.element === 'button'
    if (isInput || isButton) {
      const types = isInput ? inputTypes : buttonTypes
      const type = config.type ?? (isButton ? 'button' : 'text')
      if (!types.includes(type)) throw new TypeError(`Unsupported ${config.element} type for ${id}: ${type}`)
      control.setAttribute('type', type)
    }
    if (!isButton && config.element !== 'a') {
      node.querySelectorAll(':scope > [data-pen-control-caption]').forEach(child => child.setAttribute('data-pen-control-text', ''))
    }
    // Keep the drawn layer and the native control separately addressable.
    for (const child of node.children) child.setAttribute('aria-hidden', 'true')
    for (const child of [...node.childNodes]) {
      if (child.nodeType !== 3 || !child.textContent?.trim()) continue
      const span = document.createElement('span')
      span.setAttribute('aria-hidden', 'true')
      child.replaceWith(span)
      span.append(child)
    }
    control.setAttribute('data-pen-native-control', '')
    control.setAttribute('data-pen-control-id', id)
    node.append(control)
    controls.set(id, control)
    for (const [type, name] of handlers) {
      control.addEventListener(type, event => {
        if (control.localName === 'a' && !control.hasAttribute('href')) return
        bindings.get(id)?.[name]?.(event, control)
      }, { signal: events.signal })
    }
  }

  function updateLink(id: string, anchor: NativeControl | undefined, patch: Binding) {
    if (patch.href === undefined && patch.target === undefined) return
    if (!anchor || !('href' in anchor)) throw new TypeError(`Bind href and target to a native link (${id}).`)
    let href: string | null | undefined = patch.href
    if (href !== null && href !== undefined) {
      const error = new TypeError(`Link ${id} requires a relative URL, fragment, or HTTP(S) URL.`)
      if (typeof href !== 'string' || /[\u0000-\u001f\u007f]/u.test(href)) throw error
      href = href.trim()
      if (href) {
        let url: URL
        try { url = new URL(href, document.baseURI) } catch { throw error }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw error
      }
    }
    if (patch.target !== undefined && patch.target !== null && patch.target !== '_self' && patch.target !== '_blank') {
      throw new TypeError(`Link ${id} target must be _self or _blank.`)
    }
    if (href !== undefined) {
      if (href) anchor.setAttribute('href', href)
      else anchor.removeAttribute('href')
    }
    if (patch.target !== undefined) {
      if (patch.target) anchor.setAttribute('target', patch.target)
      else anchor.removeAttribute('target')
      if (patch.target === '_blank') anchor.rel = 'noopener'
      else anchor.removeAttribute('rel')
    }
  }

  function applyBinding(id: string, patch: Binding, initial: boolean) {
    const node = design(id)
    const control = controls.get(id)
    if (!initial && (Object.hasOwn(patch, 'element') || Object.hasOwn(patch, 'type'))) {
      throw new TypeError('Specify native control element and type when mounting.')
    }
    updateLink(id, control, patch)
    if (Object.hasOwn(patch, 'text')) {
      if (!node.hasAttribute('data-pen-text')) throw new TypeError(`Bind text to a Pen text layer (${id}).`)
      let visual = node
      if (control) {
        const existing = node.querySelector<HTMLElement>(':scope > [data-pen-bound-text]')
        if (existing) visual = existing
        else {
          visual = document.createElement('span')
          visual.setAttribute('data-pen-bound-text', '')
          visual.setAttribute('aria-hidden', 'true')
          for (const child of [...node.childNodes]) if (child !== control) child.remove()
          node.insertBefore(visual, control)
        }
      }
      const lines = String(patch.text ?? '').split('\n')
      visual.replaceChildren(...lines.flatMap((line, index) => index ? [document.createElement('br'), document.createTextNode(line)] : [document.createTextNode(line)]))
    }
    bindings.set(id, { ...bindings.get(id), ...patch })
    if (!control || 'href' in control) return
    if (patch.disabled !== undefined) control.disabled = patch.disabled
    if (patch.checked !== undefined && 'checked' in control) control.checked = patch.checked
    if (patch.placeholder !== undefined && 'placeholder' in control) control.placeholder = patch.placeholder
    if (patch.options !== undefined && control.localName === 'select') {
      const select = control as HTMLSelectElement
      const previous = select.value
      const list = patch.options.map(item => {
        const option = document.createElement('option')
        option.textContent = item.label
        option.value = item.value
        option.disabled = item.disabled ?? false
        option.defaultSelected = item.selected ?? false
        return option
      })
      select.replaceChildren(...list)
      if (!list.some(option => option.defaultSelected) && list.some(option => option.value === previous)) {
        select.value = previous
      }
    }
    if (patch.value !== undefined && control.value !== patch.value) control.value = patch.value
  }

  function refreshLabels() {
    for (const [id, control] of controls) {
      const owner = design(id)
      const drawing = [...owner.childNodes].filter(child => child !== control).map(child => child.textContent).join(' ').trim()
      const label = bindings.get(id)?.label ?? (control.localName === 'button' || control.localName === 'a' ? drawing : '')
      control.setAttribute('aria-label', label || owner.getAttribute('data-pen-name') || id)
    }
  }

  const axes = ['width', 'height'] as const
  const originalSize = Object.fromEntries(axes.map(axis => [axis, root.style.getPropertyValue(axis)]))
  function sizeComponent(options: MountOptions) {
    for (const axis of axes) {
      const size = options[axis]
      const variable = `--penx-root-${axis}`
      if (size === undefined) {
        stage.style.removeProperty(variable)
        root.style.setProperty(axis, originalSize[axis] ?? '')
      } else {
        stage.style.setProperty(variable, typeof size === 'number' ? `${size}px` : size)
        // Override the root even if Pen supplied intrinsic bounds instead of an axis declaration.
        root.style.setProperty(axis, `var(${variable})`)
      }
    }
    element.toggleAttribute('data-penx-fill-height', (typeof options.height === 'string' && options.height.includes('%')) ||
      (options.height === undefined && root.hasAttribute('data-pen-fill-height')))
    stage.style.setProperty('--penx-root-overflow', options.overflow ?? '')
  }

  function effectiveBindings(options: MountOptions) {
    const result = new Map<string, Binding>(data.controls.map(([id, control]) => [id, control]))
    for (const [id, patch] of Object.entries(options.bindings ?? {})) {
      design(id)
      const values = managed ? Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) : patch
      const binding = { ...result.get(id), ...values }
      // Snapshot nested options so reactive and in-place edits are visible on the next update.
      if (managed && binding.options) binding.options = binding.options.map(option => ({ ...option }))
      result.set(id, binding)
    }
    for (const [id, saved, defaultValue] of data.controls) {
      const binding = result.get(id)!
      if (defaultValue !== undefined && binding.value === undefined && binding.element === saved.element && binding.type === saved.type) {
        result.set(id, { ...binding, value: defaultValue })
      }
    }
    return result
  }

  function kindOf(binding?: Binding) { return binding?.element ?? (binding?.onClick ? 'button' : undefined) }

  sizeComponent(options)
  const initial = effectiveBindings(options)
  for (const [id, binding] of initial) {
    const kind = kindOf(binding)
    if (!kind && (binding.onInput || binding.onChange)) throw new TypeError(`Choose a native input, textarea or select for ${id}.`)
    if (kind && !controlElements.includes(kind)) throw new TypeError(`Unsupported native control ${kind} for ${id}.`)
    if (kind) createControl(id, { ...binding, element: kind })
  }
  function rememberText(id: string) {
    if (!originalText.has(id)) {
      originalText.set(id, [...design(id).childNodes].filter(child => child !== controls.get(id)))
    }
  }
  for (const [id, binding] of initial) {
    if (managed && Object.hasOwn(binding, 'text')) rememberText(id)
    applyBinding(id, binding, true)
  }
  refreshLabels()

  function replaceOptions(options: MountOptions) {
    if (disposed) throw new Error('This PenX component has been unmounted.')
    const next = effectiveBindings(options)
    const ids = new Set([...bindings.keys(), ...next.keys()])
    for (const id of ids) {
      const before = bindings.get(id)
      const after = next.get(id)
      if (kindOf(before) !== kindOf(after) || before?.type !== after?.type) return false
    }
    for (const id of ids) {
      const before = bindings.get(id) ?? {}
      const after = next.get(id) ?? {}
      const node = design(id)
      const control = controls.get(id)
      const patch: Binding = {}
      if (after.text !== before.text) {
        if (Object.hasOwn(after, 'text')) {
          rememberText(id)
          patch.text = after.text
        } else if (originalText.has(id)) {
          for (const child of [...node.childNodes]) if (child !== control) child.remove()
          for (const child of originalText.get(id)!) node.insertBefore(child, control ?? null)
          originalText.delete(id)
        }
      }
      if (after.href !== before.href) patch.href = after.href ?? null
      if (after.target !== before.target) patch.target = after.target ?? null
      if (after.disabled !== before.disabled) patch.disabled = after.disabled ?? false
      if (after.placeholder !== before.placeholder) patch.placeholder = after.placeholder ?? ''
      if (after.checked !== before.checked || options.bindings?.[id]?.checked !== undefined) patch.checked = after.checked ?? false
      if (JSON.stringify(after.options) !== JSON.stringify(before.options)) patch.options = after.options ?? []
      if (after.value !== before.value || options.bindings?.[id]?.value !== undefined) patch.value = after.value ?? ''
      if (!kindOf(after) && (after.onInput || after.onChange)) throw new TypeError(`Choose a native input, textarea or select for ${id}.`)
      applyBinding(id, patch, false)
      if (next.has(id)) bindings.set(id, after)
      else bindings.delete(id)
    }
    sizeComponent(options)
    refreshLabels()
    return true
  }

  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = data.stylesheet.href
  const ready = new Promise<void>((resolve, reject) => {
    sheet.addEventListener('load', () => {
      // The imported caption supplies native field typography and inset.
      for (const [id, control] of controls) {
        const caption = design(id).querySelector<HTMLElement>(':scope > [data-pen-control-text]')
        if (!caption) continue
        const appearance = document.defaultView!.getComputedStyle(caption)
        control.style.setProperty('font', appearance.font)
        control.style.setProperty('color', appearance.color)
        control.style.setProperty('padding-inline-start', `${caption.offsetLeft}px`)
      }
      stage.style.removeProperty('visibility')
      resolve()
    }, { once: true, signal: events.signal })
    sheet.addEventListener('error', () => reject(new Error(`Cannot load PenX stylesheet: ${sheet.href}`)), { once: true, signal: events.signal })
    events.signal.addEventListener('abort', () => reject(events.signal.reason), { once: true })
  })
  void ready.catch(() => {})
  shadow.append(sheet, stage)
  target.append(element)
  return {
    element,
    ready,
    getNode: (id: string) => controls.get(id) ?? designs.get(id),
    ...(managed && { replaceOptions }),
    update(patches: Record<string, Binding>) {
      if (disposed) throw new Error('This PenX component has been unmounted.')
      for (const [id, patch] of Object.entries(patches)) {
        if (!controls.has(id) && (patch.onClick || patch.onInput || patch.onChange)) throw new TypeError(`Choose a native control for ${id} when mounting.`)
        applyBinding(id, patch, false)
      }
      refreshLabels()
    },
    unmount() {
      if (disposed) return
      disposed = true
      events.abort()
      element.remove()
      controls.clear()
      designs.clear()
      bindings.clear()
      originalText.clear()
    },
  }
}

type HtmlNode = DefaultTreeAdapterMap['node']
type HtmlElement = DefaultTreeAdapterMap['element']

function* elements(node: HtmlNode): Generator<HtmlElement> {
  if ('tagName' in node) yield node
  if ('childNodes' in node) for (const child of node.childNodes) yield* elements(child)
}

export function componentArtifact(selection: ProjectedSelection, rendered: { body: string; css: string }, cssPath: string, isNative: boolean,
  managed = false, fonts: readonly BundledFont[] = []) {
  const fragment = parseFragment(rendered.body)
  const { nodeIds, warnings } = selection
  const nodes = new Map<string, { node: JsonObject; parent?: JsonObject }>()
  function index(node: JsonObject, parent?: JsonObject) {
    nodes.set(nodeIds.get(String(node.id))!, { node, parent })
    for (const child of nodeChildren(node)) index(child, node)
  }
  index(selection.root)
  const layoutCss: string[] = []
  const positionCss: string[] = []
  const controls: ComponentData['controls'] = []
  const controlHosts = new Set<HtmlElement>()
  const assets = new Set<string>()
  const mapped = new Set<string>()
  for (const element of elements(fragment)) {
    const id = element.attrs.find(attr => attr.name === 'data-pen-node-id')?.value
    const entry = id === undefined ? undefined : nodes.get(id)
    if (element.tagName === 'img') {
      const src = element.attrs.find(attr => attr.name === 'src')?.value
      if (src) assets.add(src)
    }
    if (id === undefined || !entry) continue
    const { node, parent } = entry
    const key = `p${mapped.size + 1}`
    mapped.add(id)
    element.attrs.push({ name: 'data-pen-layout', value: key })
    if (!parent) {
      element.attrs.push({ name: 'data-pen-component-root', value: '' })
      if (/^fill_container(?:\(|$)/u.test(String(node.height))) element.attrs.push({ name: 'data-pen-fill-height', value: '' })
    }
    if (node.type === 'text') element.attrs.push({ name: 'data-pen-text', value: '' })
    if (node.name) element.attrs.push({ name: 'data-pen-name', value: String(node.name) })
    if (node.type === 'text' && node.name === 'Control text') element.attrs.push({ name: 'data-pen-control-caption', value: '' })
    const layout = sizing(node, parent, isNative, warnings, id)
    if (layout.length) layoutCss.push(`[data-pen-layout="${key}"] { ${layout.join('; ')}; }`)
    if (parent && node.layoutPosition !== 'absolute' && parent.type === 'frame' && parent.layout !== 'none') {
      positionCss.push(`:where([data-pen-layout="${key}"][data-pen-control-host]) { position: relative; }`)
    }
    if (!parent) positionCss.push(`:where([data-pen-component-root][data-pen-control-host]) { position: relative; }`)
    if (selection.controls.has(id)) {
      const metadata = selection.controls.get(id)
      const control = controlMetadata(metadata)
      if (!control || element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || ['img', 'br'].includes(element.tagName)) {
        warnings.add(`The control metadata for ${id} could not be applied. Bind a supported control to a containing Pen frame.`)
        continue
      }
      let ancestor = element.parentNode
      while (ancestor && 'tagName' in ancestor && !controlHosts.has(ancestor)) ancestor = ancestor.parentNode
      if (ancestor && 'tagName' in ancestor) {
        warnings.add(`Control ${id} is inside another control and remains a visual layer. Move it to a separate Pen frame to bind it.`)
        continue
      }
      const defaultValue = savedFieldValue(node, control, metadata)
      controls.push(defaultValue === undefined ? [id, control] : [id, control, defaultValue])
      controlHosts.add(element)
    }
  }
  if (!mapped.has(selection.id)) throw new Error(`No embeddable root was rendered for ${selection.id}.`)
  for (const id of nodes.keys()) if (!mapped.has(id)) warnings.add(`Layer ${id} is unavailable for host bindings in this fragment.`)
  if ([...nodes.values()].some(({ node }) => node.layoutPosition === 'absolute' || node.layout === 'none' || node.type === 'group')) {
    warnings.add(`Free-positioned layers in ${selection.id} retain saved coordinates when resized. Use flex layout in Pen for reflow.`)
  }
  if (!isNative && [...nodes.values()].some(({ node }) => node.type === 'group')) {
    warnings.add(`CSS preview groups in ${selection.id} do not reserve bounds for their positioned children. Wrap the group in a sized frame for flow layout.`)
  }
  let css = [componentCss, ...positionCss, rendered.css, ...layoutCss].join('\n') + '\n'
  const styleAssets = new Map<string, number>()
  if (managed) {
    // Bundlers can fingerprint or inline CSS and its assets independently. Let
    // the module resolve image URLs and pass them into the shadow stylesheet.
    css = css.replace(/url\(\s*(["']?)(assets\/[a-f\d]{64}\.(?:png|jpg|webp|gif|svg|avif))\1\s*\)/giu, (_, _quote, path: string) => {
      if (!styleAssets.has(path)) styleAssets.set(path, styleAssets.size)
      assets.add(path)
      return `var(--penx-asset-${styleAssets.get(path)})`
    })
  }
  const module = [
    '// Generated PenX component. Serve this module beside its stylesheet and assets.',
    '// mount(target, { bindings, width, height, overflow }) returns element, ready, getNode, update, unmount.',
    `export const nodeIds = Object.freeze(${JSON.stringify([...mapped])});`,
    `export const controlIds = Object.freeze(${JSON.stringify(controls.map(([id]) => id))});`,
    `const data = { markup: ${JSON.stringify(serialize(fragment))},`,
    `  stylesheet: new URL(${JSON.stringify(`./${cssPath}`)}, import.meta.url),`,
    '  assets: new Map([',
    ...[...assets].map(path => `    [${JSON.stringify(path)}, new URL(${JSON.stringify(`./${path}`)}, import.meta.url)],`),
    '  ]),',
    ...(styleAssets.size ? [`  styleAssets: ${JSON.stringify([...styleAssets.keys()])},`] : []),
    ...(fonts.length ? [`  fonts: ${JSON.stringify(fonts.map(font => ({ path: font.path, family: font.family, style: font.style,
      weight: font.weight, display: font.display, ...(font.unicodeRange && { unicodeRange: font.unicodeRange }) })))},`] : []),
    `  controls: ${JSON.stringify(controls)},`,
    '};',
    `const mountComponent = ${mountComponent.toString()};`,
    'export function mount(target, options = {}) {',
    `  return mountComponent(target, options, data, ${JSON.stringify(inputTypes)}, ${JSON.stringify(buttonTypes)}, ${JSON.stringify(controlElements)});`,
    '}',
    ...(managed ? [
      `export function usesParentHeight(height) { return typeof height === 'string' ? height.includes('%') : height === undefined && ${/^fill_container(?:\(|$)/u.test(String(selection.root.height))}; }`,
      'export function mountManaged(target, options) {',
      `  return mountComponent(target, options, data, ${JSON.stringify(inputTypes)}, ${JSON.stringify(buttonTypes)}, ${JSON.stringify(controlElements)}, true);`,
      '}',
    ] : []),
    '',
  ].join('\n')
  return { css, module, nodeIds: [...mapped], controls: controls.map(([id, control]) => ({ id, ...control })) }
}
