import assert from 'node:assert/strict';
import test from 'node:test';
import { playgroundRequest, imageResults, summarizePayload, geminiText, validateInput } from './protocol.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=';
const one = new File([Buffer.from(png, 'base64')], 'user-filename.png', { type: 'image/png' });
const options = {
  model: 'sample-2.0_x',
  prompt: ' test ',
  maxTokens: '512',
  images: [],
  mask: null,
  stream: true,
};
const request = (protocol, extra = {}) => playgroundRequest({ ...options, protocol, ...extra });

test('Gemini uses the URL action and parses only text parts from the first candidate', () => {
  for (const stream of [true, false]) {
    const r = request('gemini', { stream });
    assert.equal(
      r.path,
      '/admin/playground/v1beta/models/sample-2.0_x:' +
        (stream ? 'streamGenerateContent?alt=sse' : 'generateContent')
    );
    assert.deepEqual(JSON.parse(r.body), {
      contents: [{ role: 'user', parts: [{ text: 'test' }] }],
      generationConfig: { maxOutputTokens: 512 },
    });
  }
  for (const model of [
    '.',
    '..',
    '../x',
    'x:generateContent',
    'a?a=b',
    '/a',
    'two words',
    '%2F',
    'A'.repeat(513),
  ]) {
    assert.throws(() => request('gemini', { model }), /Gemini/);
  }
  const content = {
    parts: [
      { thought: true, text: 'hidden' },
      { text: '你好' },
      { inlineData: { data: png } },
      { text: '世界' },
    ],
  };
  assert.equal(geminiText({ candidates: [{ content }, { content }] }), '你好世界');
  assert.equal(geminiText({}), '');
});

test('chat, responses and messages keep the requested token limit, stream and model fields', () => {
  for (const protocol of ['chat', 'messages', 'responses']) {
    const r = request(protocol);
    assert.equal(r.path, '/admin/playground/' + (protocol === 'chat' ? 'chat/completions' : protocol));
    const payload = JSON.parse(r.body);
    assert.equal(payload.model, options.model);
    assert.equal(payload.max_tokens ?? payload.max_output_tokens, 512);
    assert.equal(payload.input ?? payload.messages[0].content, 'test');
    assert.equal(payload.stream, true);
  }
});

test('generation sends only model and prompt, editing forwards image[] with optional mask, variations omit prompt', () => {
  const generated = request('generations', { images: [one], mask: one });
  assert.deepEqual(generated, {
    path: '/admin/playground/images/generations',
    body: JSON.stringify({ model: options.model, prompt: 'test' }),
    stream: false,
  });
  const edited = request('edits', { images: [one, one], mask: one });
  assert.equal(edited.stream, false);
  assert.equal(edited.path, '/admin/playground/images/edits');
  assert.deepEqual([...edited.body.keys()], ['model', 'prompt', 'image[]', 'image[]', 'mask']);
  assert.equal(edited.body.get('prompt'), 'test');
  assert.deepEqual(
    edited.body.getAll('image[]').map((f) => f.name),
    ['input-1.png', 'input-2.png']
  );
  assert.equal(edited.body.get('mask').type, 'image/png');
  const variation = request('variations', { images: [one], mask: one, prompt: '' });
  assert.equal(variation.path, '/admin/playground/images/variations');
  assert.deepEqual([...variation.body.keys()], ['model', 'image']);
  assert.equal(variation.body.get('image').size, one.size);
  assert.throws(() => request('edits'), /原图/);
  assert.throws(() => request('variations', { images: [one, one] }), /一张/);
  assert.throws(
    () =>
      request('edits', { images: [one], mask: new File(['not image'], 'x.svg', { type: 'image/svg+xml' }) }),
    /PNG/
  );
  assert.ok(
    validateInput({ ...options, protocol: 'edits', images: [{ type: 'image/png', size: 16 * 1024 * 1024 }] })
  );
});

test('preview only accepts local raster bytes and explicit HTTPS targets, debug summaries omit image and signed URL data', async () => {
  const value = {
    data: [
      { b64_json: png },
      { url: 'https://cdn.example.com/test.png?signature=private' },
      { url: 'http://cdn.example.com/test.png' },
      { url: 'data:text/html,abc' },
      { url: 'https://user:password@cdn.example.com/test.png' },
      { url: 'javascript:alert(123)' },
      { b64_json: btoa('<svg xmlns="http://www.w3.org/2000/svg"/>') },
      { b64_json: 'not a valid image' },
    ],
    inlineData: { data: png },
    partial_image_b64: png,
    thoughtSignature: 'sensitive',
  };
  const [local, external, ...invalid] = imageResults(value);
  assert.equal(local.kind, 'local');
  assert.equal(local.blob.type, 'image/png');
  assert.deepEqual(Buffer.from(await local.blob.arrayBuffer()), Buffer.from(png, 'base64'));
  assert.equal(external.kind, 'external');
  assert.equal(external.host, 'cdn.example.com');
  assert.ok(invalid.every((x) => x.kind === 'unavailable'));
  assert.doesNotMatch(summarizePayload(value), /iVBOR|private|cdn\.example|password|sensitive/);
});
