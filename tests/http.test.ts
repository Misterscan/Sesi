import assert from 'node:assert/strict';
import { Lexer } from '../src/lexer';
import { Parser } from '../src/parser';
import { Interpreter } from '../src/interpreter';

async function main() {
  const interpreter = new Interpreter(undefined, { safeMode: false });
  const parser = new Parser(new Lexer(`
    fn handler(req) {
      return {
        status: 200,
        headers: {"Content-Type": "application/json"},
        body: {method: req.method, path: req.path, body: req.body}
      }
    }
    let server = listen(9876, handler)
  `).scanTokens());
  const program = parser.parse();
  assert.deepEqual(parser.errors, []);
  await interpreter.interpret(program);

  const environment = (interpreter as any).currentEnv;
  try {
    const parser = new Parser(new Lexer(`
      let getResponse = web_get("http://127.0.0.1:9876/items")
      let postResponse = web_send("http://127.0.0.1:9876/items", {title: "Sesi"})
    `).scanTokens());
    const program = parser.parse();
    assert.deepEqual(parser.errors, []);
    await interpreter.interpret(program);

    const get = JSON.parse(environment.get('getResponse'));
    assert.equal(get.method, 'GET');
    assert.equal(get.path, '/items');

    const post = JSON.parse(environment.get('postResponse'));
    assert.equal(post.method, 'POST');
    assert.equal(post.path, '/items');
    assert.deepEqual(JSON.parse(post.body), { title: 'Sesi' });
    console.log('HTTP client and server tests passed');
  } finally {
    await interpreter.callSesiFunction(environment.get('server').close, []);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
