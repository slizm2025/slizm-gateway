// The request was already JSON-validated. Locate top-level string tokens without
// reserializing other values (notably integers beyond JavaScript's precision).
export function replaceResponseModel(rawBody, targetModel) {
  const replacement = JSON.stringify(targetModel);
  let depth = 0;
  let keyExpected = false;
  let modelValue = false;
  let cursor = 0;
  const parts = [];
  for (let i = 0; i < rawBody.length; i++) {
    const token = rawBody[i];
    if (token === '"') {
      const start = i;
      // Skip escaped characters without building a regex stack for large images.
      while (++i < rawBody.length && rawBody[i] !== '"') {
        if (rawBody[i] === '\\') i++;
      }
      if (depth !== 1) continue;
      if (keyExpected) {
        modelValue = JSON.parse(rawBody.slice(start, i + 1)) === 'model';
        keyExpected = false;
      } else if (modelValue) {
        parts.push(rawBody.slice(cursor, start), replacement);
        cursor = i + 1;
        modelValue = false;
      }
    } else if (token === '{' || token === '[') {
      if (depth === 1 && modelValue) throw new Error('Top-level model must be a string');
      depth++;
      if (depth === 1) keyExpected = true;
    } else if (token === '}' || token === ']') {
      if (depth === 1 && modelValue) throw new Error('Top-level model must be a string');
      depth--;
    } else if (depth === 1 && token === ',') {
      if (modelValue) throw new Error('Top-level model must be a string');
      keyExpected = true;
    }
  }
  if (!parts.length) throw new Error('Missing top-level model');
  parts.push(rawBody.slice(cursor));
  return parts.join('');
}
