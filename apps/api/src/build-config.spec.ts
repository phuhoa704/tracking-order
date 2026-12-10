import { existsSync } from 'fs';
import { resolve } from 'path';
import * as ts from 'typescript';

const API_DIR = resolve(__dirname, '..');

function norm(path: string): string {
  const forward = path.replace(/\\/g, '/');
  return process.platform === 'win32' ? forward.toLowerCase() : forward;
}

// Same rule as @nestjs/cli: tsconfig.build.json in the project directory when present, else tsconfig.json.
function buildConfigPath(): string {
  const buildConfig = resolve(API_DIR, 'tsconfig.build.json');
  return existsSync(buildConfig) ? buildConfig : resolve(API_DIR, 'tsconfig.json');
}

function parseBuildConfig(): ts.ParsedCommandLine {
  const host: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(buildConfigPath(), undefined, host);
  if (!parsed) throw new Error('build tsconfig could not be parsed');
  return parsed;
}

describe('API build configuration', () => {
  const srcDir = `${norm(resolve(API_DIR, 'src'))}/`;
  const mainSource = norm(resolve(API_DIR, 'src', 'main.ts'));

  it('compiles src/main.ts and no spec file', () => {
    const fileNames = parseBuildConfig().fileNames.map(norm);

    expect(fileNames).toContain(mainSource);
    expect(fileNames.filter((name) => name.endsWith('.spec.ts'))).toEqual([]);
  });

  it(
    'compiles no TypeScript source outside apps/api/src and emits main.ts as dist/main.js',
    () => {
      const parsed = parseBuildConfig();
      const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });

      const outsideSrc = program
        .getSourceFiles()
        .filter((file) => !file.isDeclarationFile)
        .map((file) => norm(file.fileName))
        .filter((name) => !name.includes('/node_modules/') && !name.startsWith(srcDir));
      expect(outsideSrc).toEqual([]);

      const mainFile = program.getSourceFiles().find((file) => norm(file.fileName) === mainSource);
      expect(mainFile).toBeDefined();

      const emitted: string[] = [];
      program.emit(mainFile, (fileName) => {
        emitted.push(norm(fileName));
      });

      expect(emitted.filter((name) => name.endsWith('.js'))).toEqual([
        norm(resolve(API_DIR, 'dist', 'main.js')),
      ]);
    },
    60_000,
  );
});
