import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fitText } from '../../memory-filestore/src/recall/budget.mjs';
import { sliceBySelector } from '../../memory-filestore/src/semantics/discourse.mjs';

/**
 * Local directory SourceProvider (test/real reader for source_reference_only material). Memory does not
 * own these bytes; it only reads them on `open`. status(): 'online' when the root exists, else 'offline'
 * — so FIX-14 can distinguish source_unavailable (configured but offline) from capability_unavailable.
 */
export function directoryProvider({ sourceSystem, root }) {
  const safe = async key => {
    const base = await fs.realpath(root);
    const file = await fs.realpath(path.resolve(base, key));
    const relative = path.relative(base, file);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
      throw Object.assign(new Error('source key escapes the provider root'), { code: 'SOURCE_PATH_FORBIDDEN' });
    return file;
  };
  return {
    describe: async () => ({ providerId: `dir:${sourceSystem}`, supportedMediaTypes: ['text/plain', 'text/markdown'], operations: ['source.read'],
      selectorSchemaIds: ['che.selector.text-codepoint/v1'], version: '1' }),
    status: async () => { try { await fs.access(root); return 'online'; } catch { return 'offline'; } },
    async openSource(request) {
      let bytes;
      try {
        const [, , , key] = JSON.parse(request.source.sourceId.replace(/^che-source:/, ''));
        bytes = await fs.readFile(await safe(key));
      } catch (e) { return { status: 'source_unavailable', source: request.source, reason: `provider_read_failed:${e.code}` }; }
      if (request.source.contentHash && createHash('sha256').update(bytes).digest('hex') !== request.source.contentHash)
        return { status: 'failed', source: request.source, code: 'SOURCE_VERSION_MISMATCH', phase: 'provider.read', message: 'provider bytes differ from the admitted source version' };
      const text = sliceBySelector(bytes.toString('utf8'), request.source.selector);
      if (text === undefined) return { status: 'failed', source: request.source, code: 'SELECTOR_UNSUPPORTED_OR_OUT_OF_RANGE', phase: 'provider.read', message: 'bad selector' };
      const budget = Math.min(request.maxBytes ?? Infinity, request.maxTokens ?? Infinity);
      const exposed = fitText(text, budget).text;
      return { status: 'ok', parts: [{ kind: 'text', text: exposed, source: request.source }], providerId: `dir:${sourceSystem}`,
        provenance: [request.source], ...(exposed !== text ? { incomplete: true } : {}) };
    },
  };
}
