#!/usr/bin/env node
require('@dotenvx/dotenvx').config();
// Prevent pkg from injecting its executable path into every child process.
// An empty value tells pkg to leave the child's environment alone.
if (process.pkg) process.env.PKG_EXECPATH = '';

if (typeof globalThis.File === 'undefined') {
  const Blob = globalThis.Blob || require('buffer').Blob;
  globalThis.File = class File extends Blob {
    constructor(parts, name, options = {}) {
      super(parts, options);
      this.name = name;
      this.lastModified = options.lastModified || (options.lastModifiedDate ? options.lastModifiedDate.getTime() : Date.now());
    }
  };
}

const { runSesiFile, runSesi, compileSesiForBrowser } = require('../dist/index.js');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);

const argsHeader = `
Sesi Programming Language v1.9.3-beta

Usage:
  sesi <file> [options] <args>  Run a Sesi program
  sesi -l                Run a Sesi program with local file access
  sesi -e "code"         Evaluate Sesi code directly
  sesi -h <query>        Ask for help from our Sesira
  sesi -s                Launch Sesi Studio IDE
  sesi --repl            Start interactive Sesi REPL
  sesi -v                Show version
  sesi -enc <file>       Encrypt a file
  sesi -dec <file>       Decrypt a file
  sesi -r <file>         Show the raw parser output
  sesi -c <file>         Check syntax of a file
  sesi --ast <file>      Show the AST of a file
  sesi --tokens <file>   Show the tokens of a file
  sesi -t <file>         Run via legacy tree-walking interpreter
  sesi -bd <file>        Print disassembled bytecode
  sesi --timeout <ms>    Abort execution after a deadline
  sesi --profile <file>  Print runtime performance measurements
  sesi build <file.sesi>  Compile Sesi to minified browser JavaScript
  sesi build <file.sesi> --desktop  Package a Sesi web app for desktop
  sesi install           Install all dependencies listed in sesi.json
  sesi install <pkg>     Install a third-party package (e.g. owner/repo#ref)

  Options:
  -v, version            Show version
  --repl                 Start interactive Sesi REPL
  -l, local              Disable safe mode (Unsandboxed)
  -a, --allowed-paths    Comma-separated list of allowed directories
  -e, --eval             Evaluate Sesi code directly
  -enc, --encrypt        Encrypt a file
  -dec, --decrypt        Decrypt a file
  -p, --password         Password for encryption/decryption
  -v, --version          Show version
  -h, --help             Show this help
  -r, --raw              Show the raw parser output
  -s, --studio           Launch Sesi Studio IDE
  -c, --check, --dry     Check syntax, compilation, and symbols without executing
  --ast                  Show the AST
  --tokens               Show the tokens
  -t, --tree             Run via legacy tree-walking interpreter fallback
  -bd, --byte-dump       Print disassembled bytecode and exit
  --timeout <ms>         Abort execution after the given milliseconds
  --profile              Collect and print runtime performance measurements
  -i, install            Install all dependencies listed in sesi.json
  build                  Compile Sesi to minified browser JavaScript

`;

function parseArgs(args) {
  if (args[0] === 'install' || args[0] === '-i') {
    return {
      install: true,
      installPackage: args[1],
      sesiOptions: {
        safeMode: false,
        allowedPaths: [process.cwd()]
      }
    };
  }

  const options = {
    file: null,
    eval: null,
    helpQuery: null,
    helpFile: null,
    encryptFile: null,
    decryptFile: null,
    password: null,
    repl: false,
    studio: false,
    buildFile: null,
    desktopBuild: false,
    sesiOptions: {
      safeMode: process.env.SESI_SAFE_MODE !== 'false',
      allowedPaths: [process.cwd()],
      raw: false,
      cli: false,
      args: []
    }
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const isHelpFlag = arg === 'help' || arg === '-h';

    if (arg === '-v' || arg === 'version') {
      console.log('Sesi v1.9.3-beta');
      process.exit(0);
    } else if (isHelpFlag && i === 0 && !options.file && !options.eval) {
      if (args[i + 1] && !args[i + 1].startsWith('-')) {
        options.helpQuery = args.slice(i + 1).join(' ').trim();
        break;
      } else {
        console.log(argsHeader);
        process.exit(0);
      }
    } else if (isHelpFlag && options.file) {
      options.helpFile = options.file;
      options.helpQuery = args[i + 1] && !args[i + 1].startsWith('-')
        ? args.slice(i + 1).join(' ').trim()
        : 'Help me understand this file.';
      break;
    } else if (arg === '-e' || arg === '--eval') {
      options.eval = args[++i];
    } else if (arg === '-enc' || arg === '--encrypt') {
      options.encryptFile = args[++i];
    } else if (arg === '-dec' || arg === '--decrypt') {
      options.decryptFile = args[++i];
    } else if (arg === '-p' || arg === '--password') {
      options.password = args[++i];
    } else if (arg === '-l' || arg === 'local') {
      options.sesiOptions.safeMode = false;
      options.sesiOptions.allowLocalFs = true;
    } else if (arg === '-a' || arg === '--allowed-paths') {
      const paths = args[++i].split(',');
      options.sesiOptions.allowedPaths.push(...paths.map(p => path.resolve(p)));
    } else if (arg === 'build' && i === 0) {
      options.buildFile = args[++i] || true;
    } else if (arg === '--desktop' && options.buildFile) {
      options.desktopBuild = true;
    } else if ((!arg.startsWith('-') || arg === '-') && !options.file && !options.eval && !options.encryptFile && !options.decryptFile) {
      options.file = arg;
    } else if (arg == '-r' || arg == '--raw') {
      options.sesiOptions.raw = true;
    } else if (arg == '--ast') {
      options.sesiOptions.ast = true;
    } else if (arg == '--tokens') {
      options.sesiOptions.tokens = true;
    } else if (arg === '-c' || arg === '--check' || arg === '--dry') {
      options.sesiOptions.dry = true;
    } else if (arg === '-bd' || arg === '--byte-dump') {
      options.sesiOptions.bytecodeDump = true;
    } else if (arg === '-t' || arg === '--tree') {
      options.sesiOptions.treeWalker = true;
    } else if (arg === '--timeout') {
      const timeoutMs = Number(args[++i]);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        console.error('Error: --timeout expects a positive number of milliseconds.');
        process.exit(1);
      }
      options.sesiOptions.timeoutMs = Math.floor(timeoutMs);
    } else if (arg === '--profile') {
      options.sesiOptions.profile = true;
    } else if (arg === '--repl') {
      options.repl = true;
    } else if (arg === '--studio' || arg === '-s') {
      options.studio = true;
    }
  }

  if (options.file && !options.helpQuery) {
    const fileIndex = args.indexOf(options.file);
    if (fileIndex !== -1) {
      options.sesiOptions.args = args.slice(fileIndex + 1);
    }
  } else if (options.eval) {
    const evalIndex = args.findIndex(arg => arg === '-e' || arg === '--eval');
    if (evalIndex !== -1) {
      options.sesiOptions.args = args.slice(evalIndex + 2);
    }
  }

  return options;
}

async function startRepl() {
  const readline = require('readline');
  const { Lexer, Parser, Interpreter } = require('../dist/index.js');

  const interpreter = new Interpreter(process.cwd());

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'sesi> '
  });

  console.log('Welcome to Sesi! Type code and press Enter.');
  console.log('Type .exit or press Ctrl+C to quit.');
  rl.prompt();

  // A trailing `if` with no `else` is held so `else` can follow on the next line
  let pending = null;

  const endsWithOpenIf = (statement) => {
    if (!statement || statement.type !== 'IfStatement') return false;
    let node = statement;
    while (node.elseBranch && node.elseBranch.type === 'IfStatement') node = node.elseBranch;
    return !node.elseBranch;
  };

  // Returns true when the code was held back instead of executed
  const runCode = async (code, canHold) => {
    try {
      const program = new Parser(new Lexer(code).scanTokens()).parse();
      const statements = program.statements;

      if (canHold && endsWithOpenIf(statements[statements.length - 1])) {
        pending = code;
        return true;
      }

      for (const statement of statements) {
        if (statement.type === 'ExpressionStatement') {
          const val = await interpreter.evaluateExpression(statement.expression);
          if (val !== null && val !== undefined) {
            console.log(`=> ${JSON.stringify(val)}`);
          }
        } else {
          await interpreter.interpret({ type: 'Program', statements: [statement] });
        }
      }
    } catch (error) {
      console.error(`Error: ${error.message}`);
    }
    return false;
  };

  const flushPending = async () => {
    if (pending === null) return;
    const code = pending;
    pending = null;
    await runCode(code, false);
  };

  // Lines are handled one at a time so async network calls finish before the next prompt
  let queue = Promise.resolve();
  rl.on('line', (text) => {
    queue = queue.then(async () => {
      const trimmed = text.trim();
      if (trimmed === '.exit') {
        await flushPending();
        rl.close();
        return;
      }

      let code = trimmed;
      if (pending !== null) {
        if (/^else\b/.test(trimmed)) {
          code = `${pending}\n${trimmed}`;
          pending = null;
        } else {
          await flushPending();
        }
      }

      const held = code ? await runCode(code, true) : false;
      rl.setPrompt(held ? '...> ' : 'sesi> ');
      rl.prompt();
    });
  });

  rl.on('close', () => {
    queue.then(flushPending).then(() => process.exit(0));
  });
}

const parsed = parseArgs(args);

async function main() {
  if (parsed.buildFile) {
    try {
      if (parsed.buildFile === true) throw new Error('build needs a .sesi file path.');
      const input = path.resolve(parsed.buildFile);
      if (parsed.desktopBuild) {
        const { buildDesktop } = require('./web-desktop-build.cjs');
        const output = await buildDesktop(input, compileSesiForBrowser);
        console.log(`Desktop application: ${output}`);
        return;
      }
      const output = input.replace(/\.sesi$/, '.js');
      const result = compileSesiForBrowser(input, output);
      console.log(`Compiled JavaScript: ${output}`);
      if (result.launchPage) console.log(`Browser launch page: ${result.launchPage}`);
      if (result.worker) console.log(`Browser request handler: ${result.worker}`);
      if (result.assets) console.log(`Bundled assets: ${result.assets}`);
    } catch (error) {
      console.error(`${parsed.desktopBuild ? 'Desktop build' : 'Browser compilation'} failed: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (parsed.install) {
    const { runInstall } = require('../dist/index.js');
    await runInstall(parsed.installPackage).catch((error) => {
      console.error('Package installation failed:', error.message);
      process.exit(1);
    });
    return;
  }

  if (parsed.studio) {
    const studioServerPaths = [
      path.join(path.dirname(process.execPath), 'sesi-studio', 'studio.sesi'),
      path.join(__dirname, '..', 'sesi-studio', 'studio.sesi'),
    ];
    const studioServerPath = studioServerPaths.find(candidate => fs.existsSync(candidate));
    if (studioServerPath) {
      console.log('Launching Sesi Studio...');
      const installedStudioPath = studioServerPaths[0];
      if (studioServerPath === installedStudioPath) {
        process.env.SESI_STUDIO_PROJECT_ROOT = process.cwd();
        process.chdir(path.dirname(process.execPath));
      }
      const studioOptions = {
        ...parsed.sesiOptions,
        safeMode: false,
        allowLocalFs: true,
        treeWalker: true
      };
      await runSesiFile(studioServerPath, studioOptions).catch((error) => {
        console.error('Fatal error in Sesi Studio:', error.message);
        process.exit(1);
      });
    } else {
      console.error('Error: Sesi Studio backend not found. Checked: ' + studioServerPaths.join(', '));
      process.exit(1);
    }
    return;
  }

  if (parsed.repl || (!parsed.file && !parsed.eval && !parsed.helpQuery && !parsed.encryptFile && !parsed.decryptFile)) {
    if (parsed.repl || process.stdin.isTTY) {
      await startRepl();
      return;
    } else {
      console.log(argsHeader);
      process.exit(0);
    }
  }

  if (parsed.encryptFile || parsed.decryptFile) {
    const password = parsed.password || process.env.SESI_PASSWORD;
    if (!password) {
      console.error('Error: Password is required for encryption/decryption. Use -p <password> or set the SESI_PASSWORD environment variable.');
      process.exit(1);
    }
    const crypto = require('crypto');
    const targetFile = parsed.encryptFile || parsed.decryptFile;
    const isEncrypt = !!parsed.encryptFile;

    if (!fs.existsSync(targetFile)) {
      console.error(`Error: File not found: ${targetFile}`);
      process.exit(1);
    }

    const content = fs.readFileSync(targetFile, 'utf-8');
    try {
      const algorithm = 'aes-256-cbc';
      const key = crypto.createHash('sha256').update(String(password)).digest();

      if (isEncrypt) {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv(algorithm, key, iv);
        let encrypted = cipher.update(content, 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const finalOutput = iv.toString('hex') + ':' + encrypted;
        fs.writeFileSync(targetFile, finalOutput, 'utf-8');
        console.log(`Successfully encrypted ${targetFile}`);
      } else {
        const parts = content.split(':');
        if (parts.length !== 2) throw new Error('Invalid encrypted format');
        const iv = Buffer.from(parts[0], 'hex');
        const decipher = crypto.createDecipheriv(algorithm, key, iv);
        let decrypted = decipher.update(parts[1], 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        fs.writeFileSync(targetFile, decrypted, 'utf-8');
        console.log(`Successfully decrypted ${targetFile}`);
      }
    } catch (e) {
      console.error(`Error during ${isEncrypt ? 'encryption' : 'decryption'}:`, e.message);
      process.exit(1);
    }
    return;
  }

  if (parsed.helpQuery) {
    parsed.sesiOptions.args = [parsed.helpQuery];
    if (parsed.helpFile) {
      parsed.sesiOptions.args.push(path.resolve(parsed.helpFile));
    }
    const copilotPath = path.join(__dirname, '../chatbot/sesira.sesi');
    await runSesiFile(copilotPath, parsed.sesiOptions).catch((error) => {
      console.error('Fatal error with Sesira:', error.message);
      process.exit(1);
    });
  } else if (parsed.eval) {
    await runSesi(parsed.eval, process.cwd(), parsed.sesiOptions).catch((error) => {
      console.error('Fatal error:', error.message);
      process.exit(1);
    });
  } else if (parsed.file === '-') {
    let input = '';
    process.stdin.on('data', data => { input += data; });
    process.stdin.on('end', async () => {
      await runSesi(input, process.cwd(), parsed.sesiOptions).catch((error) => {
        console.error('Fatal error:', error.message);
        process.exit(1);
      });
    });
  } else if (parsed.file) {
    if (!fs.existsSync(parsed.file)) {
      console.error(`Error: File not found: ${parsed.file}`);
      process.exit(1);
    }
    await runSesiFile(parsed.file, parsed.sesiOptions).catch((error) => {
      console.error('Fatal error:', error.message);
      process.exit(1);
    });
  } else if (parsed.raw) {
    const content = fs.readFileSync(parsed.file, 'utf-8');
    await runSesi(content, process.cwd(), { ...parsed.sesiOptions, raw: true }).catch((error) => {
      console.error('Fatal error:', error.message);
      process.exit(1);
    });
  }
}

main();
