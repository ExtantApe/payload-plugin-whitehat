import type { CollectionConfig, Config, Plugin } from 'payload'

/**
 * A made-up plugin with link fields, and switches for how it treats them. The switches are read at run time, so one
 * Payload instance plays every variant. Nothing here is a real plugin, and it doesn't import Whitehat.
 */
export const linkState = {
  /**
   * off: stores anything. validate: refuses anything but a plain http(s) link with a 400. sanitize: quietly stores
   * null instead. naive: refuses only a value that starts with "javascript:". trim: strips spaces and tabs, then
   * stores. echo: stores null but keeps the value in a hidden field and hands it back on read.
   */
  guard: 'off' as 'off' | 'validate' | 'sanitize' | 'naive' | 'trim' | 'echo',
}

/** The fixture's own idea of a safe link: empty, or http(s) with a host and no user name or password. */
const safe = (v: unknown) => v === null || v === undefined || v === '' || (typeof v === 'string' && /^https?:\/\/[^\s/@\\?#]+(?:[/?#]\S*)?$/i.test(v))
const LINKS = ['website', 'backupUrl'] as const

const validate = (value: unknown) => {
  if (linkState.guard === 'validate' && !safe(value)) return 'Only http and https links are allowed.'
  if (linkState.guard === 'naive' && typeof value === 'string' && value.startsWith('javascript:')) return 'No scripts.'
  return true as const
}

const clean = (data: Record<string, unknown>, at: (d: Record<string, unknown>) => Record<string, unknown> | undefined) => {
  const box = at(data)
  if (!box) return
  for (const k of [...LINKS, 'href']) {
    if (!(k in box)) continue
    const v = box[k]
    if (linkState.guard === 'sanitize' && !safe(v)) box[k] = null
    if (linkState.guard === 'trim' && typeof v === 'string') box[k] = v.replace(/[\s]/g, '')
    if (linkState.guard === 'echo' && k === 'website' && !safe(v)) {
      box.shadow = v
      box[k] = null
    }
  }
}

const links: CollectionConfig = {
  slug: 'links',
  access: { read: () => true, create: ({ req }) => Boolean(req.user), update: ({ req }) => Boolean(req.user && !(req.user as { readOnly?: boolean }).readOnly), delete: () => false },
  hooks: {
    beforeChange: [
      ({ data }) => {
        clean(data, (d) => d)
        clean(data, (d) => (d.cta && typeof d.cta === 'object' ? (d.cta as Record<string, unknown>) : undefined))
        return data
      },
    ],
    afterRead: [({ doc }) => (linkState.guard === 'echo' && doc.shadow ? { ...doc, website: doc.shadow } : doc)],
  },
  fields: [
    { name: 'title', type: 'text', required: true },
    { name: 'website', type: 'text', validate },
    { name: 'linkLabel', type: 'text' },
    { name: 'backupUrl', type: 'textarea', validate },
    { name: 'cta', type: 'group', fields: [{ name: 'href', type: 'text', label: 'Button link', validate }] },
    { name: 'shadow', type: 'text', admin: { hidden: true } },
  ],
}

export const linkPlugin =
  (): Plugin =>
  (config: Config): Config => ({ ...config, collections: [...(config.collections ?? []), links] })
