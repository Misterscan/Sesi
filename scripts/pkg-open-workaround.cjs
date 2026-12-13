// pkg's ESM-to-CJS transform leaves open's top-level __dirname declaration
// inside Node's CommonJS wrapper, where it conflicts with the wrapper argument.
const path = require('node:path');
const transformer = require('@yao-pkg/pkg/lib-es5/esm-transformer');
const transform = transformer.transformESMtoCJS;

transformer.transformESMtoCJS = function (code, filename) {
  const result = transform(code, filename);
  const normalized = filename.split(path.sep).join('/');
  if (result.isTransformed && normalized.endsWith('/@azure/identity/node_modules/open/index.js')) {
    return { ...result, code: `(function () {\n${result.code}\n})();\n` };
  }
  return result;
};
