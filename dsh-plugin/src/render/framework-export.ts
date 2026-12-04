export type ComponentFramework = 'vanilla' | 'react' | 'vue'

// Both adapters use the same imperative host so their binding and loader
// behavior stays consistent. Each rendered wrapper owns its host instance.
const host = `function createHost() {
  let active;
  let callbacks;
  function clear() {
    const instance = active;
    active = undefined;
    instance?.unmount();
  }
  function report(error) {
    try {
      if (callbacks?.onLoadError) callbacks.onLoadError(error);
      else console.error(error);
    } catch (callbackError) {
      console.error(callbackError);
    }
  }
  return {
    handle: {
      get element() { return active?.element; },
      getNode(id) { return active?.getNode(id); },
    },
    update(target, options, nextCallbacks) {
      callbacks = nextCallbacks;
      try {
        if (active?.replaceOptions(options)) return;
        clear();
        const instance = mountManaged(target, options);
        active = instance;
        void instance.ready.then(() => {
          if (active !== instance) return;
          try { callbacks?.onReady?.(instance); } catch (error) { report(error); }
        }, error => {
          if (active !== instance) return;
          clear();
          report(error);
        });
      } catch (error) {
        clear();
        report(error);
      }
    },
    dispose() {
      callbacks = undefined;
      clear();
    },
  };
}`

const react = `const useCommitEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;

export default forwardRef(function PenXComponent(props, ref) {
  const { bindings, width, height, overflow, onReady, onLoadError, children, style, ...attrs } = props;
  const target = useRef(null);
  const [host] = useState(createHost);
  useImperativeHandle(ref, () => host.handle, [host]);
  useCommitEffect(() => () => host.dispose(), [host]);
  useCommitEffect(() => {
    host.update(target.current, { bindings, width, height, overflow }, { onReady, onLoadError });
  });
  return createElement('div', { ...attrs, ref: target, style: usesParentHeight(height) ? { height: '100%', ...style } : style });
});`

const vue = `export default defineComponent({
  name: 'PenXComponent',
  props: {
    bindings: Object,
    width: [Number, String],
    height: [Number, String],
    overflow: String,
    onReady: Function,
    onLoadError: Function,
  },
  setup(props, { expose }) {
    const target = ref(null);
    const host = createHost();
    expose(host.handle);
    watchEffect(() => {
      if (!target.value) return;
      const { bindings, width, height, overflow, onReady, onLoadError } = props;
      host.update(target.value, { bindings, width, height, overflow }, { onReady, onLoadError });
    }, { flush: 'post' });
    onBeforeUnmount(() => host.dispose());
    return () => h('div', { ref: target, style: usesParentHeight(props.height) ? { height: '100%' } : undefined });
  },
});`

export function frameworkArtifact(framework: Exclude<ComponentFramework, 'vanilla'>, runtimePath: string) {
  const dependencies = framework === 'react'
    ? "import { createElement, forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';"
    : "import { defineComponent, h, onBeforeUnmount, ref, watchEffect } from 'vue';"
  return [
    dependencies,
    `import { mountManaged, usesParentHeight } from ${JSON.stringify(`./${runtimePath}`)};`,
    `export { controlIds, nodeIds } from ${JSON.stringify(`./${runtimePath}`)};`,
    '', host, '', framework === 'react' ? react : vue, '',
  ].join('\n')
}
