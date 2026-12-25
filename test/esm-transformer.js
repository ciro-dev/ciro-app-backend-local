// @nestjs/mapped-types 12 ships ESM only, which Jest's CommonJS runtime cannot
// load. This compiles its files to CommonJS. The package builds its own
// `require` from `import.meta.url`; under CommonJS the module wrapper already
// has one, so that line is dropped.
//
// The MongoDB driver loads `os` with `import()`, which Jest's CommonJS runtime
// cannot do either. The driver hides the error and sends an empty handshake,
// which the server refuses. This turns the call into a `require`.
const { createHash } = require('crypto');
const ts = require('typescript');

const OWN_REQUIRE = /^const require = createRequire\(import\.meta\.url\);$/m;

module.exports = {
  process(sourceText, sourcePath) {
    const { outputText } = ts.transpileModule(
      sourceText.replace(OWN_REQUIRE, ''),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: sourcePath,
      },
    );
    return { code: outputText };
  },
  getCacheKey(sourceText, sourcePath) {
    return createHash('sha1')
      .update(__filename + ts.version + sourcePath + sourceText)
      .digest('hex');
  },
};
