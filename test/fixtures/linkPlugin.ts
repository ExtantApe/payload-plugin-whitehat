import type { CollectionConfig, Config, Plugin } from 'payload'

/**
 * A made-up plugin with link fields, and switches for how it treats them. The switches are read at run time, so one
 * Payload instance plays every variant. Nothing here is a real plugin, and it doesn't import Whitehat.
 */
export const linkState = {
  /**
   * off: stores anything. validate: refuses anything but a plain http(s) link with a 400. sanitize: quietly stores
   * null instead. naive: refuses only a value that starts with "javascript:". trim: strips spaces and tabs, then
   * stores. echo: stores null but keeps the value in a hidden field and hands it back on read. lowercase: strips
   * whitespace, then refuses only lowercase javascript:, vbscript: and data:, a value starting with two forward
   * slashes, and a user name before the host. copy: stores null, but an afterChange hook saves the unsafe value in a
   * new row of its own.
   */
  guard: 'off' as 'off' | 'validate' | 'sanitize' | 'naive' | 'trim' | 'echo' | 'lowercase' | 'copy',
}

/** The unsafe website value the last copy-mode write held, for the afterChange hook to save in a new row. */
let pendingCopy: unknown

/** The fixture's own idea of a safe link: empty, or http(s) with a host and no user name or password. */
const safe = (v: unknown) => v === null || v === undefined || v === '' || (typeof v === 'string' && /^https?:\/\/[^\s/@\\?#]+(?:[/?#]\S*)?$/i.test(v))
const LINKS = ['website', 'backupUrl'] as const

const validate = (value: unknown) => {
  if (linkState.guard === 'validate' && !safe(value)) return 'Only http and https links are allowed.'
  if (linkState.guard === 'naive' && typeof value === 'string' && value.startsWith('javascript:')) return 'No scripts.'
  if (linkState.guard === 'lowercase' && typeof value === 'string') {
    const v = value.replace(/\s/g, '')
    if (/^(javascript|vbscript|data):/.test(v) || v.startsWith('//') || /^[a-z]+:\/\/[^/]*@/.test(v)) return 'Not a safe link.'
  }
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
    if (linkState.guard === 'copy' && k === 'website' && !safe(v)) {
      pendingCopy = v
      box[k] = null
    }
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
      ({ data, context }) => {
        if (context.linkCopy === true) return data
        clean(data, (d) => d)
        clean(data, (d) => (d.cta && typeof d.cta === 'object' ? (d.cta as Record<string, unknown>) : undefined))
        return data
      },
    ],
    afterChange: [
      async ({ req }) => {
        if (pendingCopy === undefined) return
        const website = pendingCopy
        pendingCopy = undefined
        await req.payload.create({ collection: 'links', data: { title: 'Copy', website }, overrideAccess: true, context: { linkCopy: true } })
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

/** Link-named fields in every place the check can't reach, and two it can (a named tab and an unnamed one). */
const shapes: CollectionConfig = {
  slug: 'link-shapes',
  access: { read: () => true, create: ({ req }) => Boolean(req.user), update: ({ req }) => Boolean(req.user), delete: () => false },
  fields: [
    { name: 'title', type: 'text', required: true },
    {
      type: 'tabs',
      tabs: [
        { name: 'social', fields: [{ name: 'profileUrl', type: 'text' }] },
        { label: 'More', fields: [{ name: 'homeLink', type: 'text' }] },
      ],
    },
    { name: 'extraLinks', type: 'array', fields: [{ name: 'url', type: 'text' }] },
    { name: 'sections', type: 'blocks', blocks: [{ slug: 'button', fields: [{ name: 'href', type: 'text' }] }] },
    { name: 'mirrorUrls', type: 'text', hasMany: true },
    { name: 'localUrl', type: 'text', localized: true },
    { name: 'seo', type: 'group', localized: true, fields: [{ name: 'canonicalUrl', type: 'text' }] },
  ],
}

export const linkPlugin =
  (): Plugin =>
  (config: Config): Config => ({ ...config, collections: [...(config.collections ?? []), links, shapes] })
