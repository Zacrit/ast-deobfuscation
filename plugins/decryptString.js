// 字符串解密插件：把 `_0x56ae('0x1', 'key')` 这类双参解密调用还原成字符串字面量，
// 并在全部替换完成后清理解密脚手架（字符串数组、解密函数、轮转 IIFE）。
const types = require('@babel/types');
const logger = require('../utils/logger');
const { createDecryptor } = require('./decrypt');

// program 节点 -> { info, cache } | null
const stateByProgram = new WeakMap();

function getState(programPath) {
  const key = programPath.node;
  if (stateByProgram.has(key)) return stateByProgram.get(key);

  let info = null;
  try {
    info = createDecryptor(programPath);
  } catch (e) {
    logger.warn('字符串解密器提取失败，跳过解密：' + e.message);
  }
  const state = info ? { info, cache: new Map(), broken: false } : null;
  stateByProgram.set(key, state);
  return state;
}

// 从 Program 顶层删除若干个 VariableDeclarator 节点
function removeDeclarators(programPath, declNodes) {
  const target = new Set(declNodes);
  for (const stmtPath of programPath.get('body')) {
    if (!stmtPath.isVariableDeclaration()) continue;
    const decls = stmtPath.get('declarations');
    if (!decls.some((d) => target.has(d.node))) continue;
    const keep = decls.filter((d) => !target.has(d.node));
    if (keep.length === 0) stmtPath.remove();
    else stmtPath.node.declarations = keep.map((d) => d.node);
  }
}

// 路径是否位于某个祖先节点内部（按 path 链判断，节点可能有 start/end 被改动的问题）
function isInsideNode(p, ancestorNode) {
  let cur = p;
  while (cur) {
    if (cur.node === ancestorNode) return true;
    cur = cur.parentPath;
  }
  return false;
}

function cleanupScaffold(programPath, info) {
  // 先重建绑定信息，确认解密函数是否还有未解密的调用点
  programPath.scope.crawl();

  const decBinding = programPath.scope.getBinding(info.name);
  // 解密函数体内可能还会引用自身（例如 _0x56ae['once']、_0x56ae['initialized'] 等反调试标记），
  // 这些不算外部调用点；只有函数外部还有引用时才保留整个解密脚手架。
  const externalRefs = decBinding
    ? decBinding.referencePaths.filter((r) => !isInsideNode(r, info.chosenStmtPath.node))
    : [];
  if (externalRefs.length > 0) return; // 还有解不掉的调用，保留解密函数

  removeDeclarators(programPath, [info.chosenDeclPath.node]);
  if (info.rotationStmtPath && !info.rotationStmtPath.removed) {
    info.rotationStmtPath.remove();
  }

  programPath.scope.crawl();
  const arrBinding = programPath.scope.getBinding(info.arrayDeclPath.node.id.name);
  if (!arrBinding || !arrBinding.referenced) {
    removeDeclarators(programPath, [info.arrayDeclPath.node]);
  }
  programPath.scope.crawl();
}

const decryptString = {
  Program: {
    enter(path) {
      getState(path);
    },
    exit(path) {
      const state = stateByProgram.get(path.node);
      if (state) cleanupScaffold(path, state.info);
    },
  },

  CallExpression(path) {
    const callee = path.node.callee;
    if (!types.isIdentifier(callee)) return;

    const programPath = path.findParent((p) => p.isProgram());
    if (!programPath) return;
    const state = getState(programPath);
    if (!state || callee.name !== state.info.name) return;
    if (state.broken) return;

    const args = path.node.arguments;
    if (args.length !== 2) return;
    if (!args.every((a) => types.isStringLiteral(a) || types.isNumericLiteral(a))) return;

    const [indexArg, keyArg] = args;
    const cacheKey = `${typeof indexArg.value}:${indexArg.value}|${String(keyArg.value)}`;
    let value;
    if (state.cache.has(cacheKey)) {
      value = state.cache.get(cacheKey);
    } else {
      try {
        value = state.info.decrypt(indexArg.value, keyArg.value);
      } catch (e) {
        const timeout = e && (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /Script execution timed out/i.test(String(e.message || '')));
        if (timeout) {
          // 解密函数在沙箱里死循环：标记后跳过同一阶段的所有后续调用，保留脚手架，避免拖死整个工序
          state.broken = true;
          logger.warn('字符串解密超时，跳过剩余解密调用并保留解密脚手架：' + path.toString());
          return;
        }
        logger.warn('字符串解密失败，跳过：' + path.toString() + ' -> ' + e.message);
        return;
      }
      state.cache.set(cacheKey, value);
    }

    if (typeof value !== 'string') return;
    logger.log('字符串解密---', path.toString(), '--->', JSON.stringify(value));
    path.replaceWith(types.stringLiteral(value));
  },
};

module.exports = decryptString;
