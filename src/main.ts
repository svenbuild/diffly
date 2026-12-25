import { mount } from 'svelte'
import { markStartupProfile } from './lib/app/startup-profile'
import './app.css'
import './styles/workspace.css'
import './styles/responsive.css'
import App from './App.svelte'
import { resolveVariant } from './lib/theme'
import { applyAppearanceToRoot } from './lib/app/theme-controller'
import { normalizeAppearanceSettings } from './lib/theme/runtime'

markStartupProfile('renderer-entry')

const systemPrefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
const appearance = normalizeAppearanceSettings(undefined)
applyAppearanceToRoot(
  document.documentElement,
  appearance,
  systemPrefersDark,
  resolveVariant(appearance.mode, systemPrefersDark),
)

const app = mount(App, {
  target: document.getElementById('app')!,
})

markStartupProfile('app-mounted')

export default app
