import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRemoteApp, type RemoteApp } from './app.js';
import { loadRemoteConfig } from './config.js';

export type NodeHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

interface LazyAppState {
  app?: RemoteApp;
  error?: Error;
}

function createLazyApp(env: NodeJS.ProcessEnv): () => LazyAppState {
  const state: LazyAppState = {};
  return () => {
    if (state.app || state.error) return state;
    try {
      state.app = createRemoteApp({ config: loadRemoteConfig(env) });
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      state.error = error;
      console.error(`[mcp-remote] Configuración inválida: ${error.message}`);
    }
    return state;
  };
}

function rejectWithServerError(res: ServerResponse): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.statusCode = 500;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(
    JSON.stringify({
      error: 'server_error',
      error_description: 'MCP remoto mal configurado.',
    }),
  );
}

export function createVercelMcpHandler(env: NodeJS.ProcessEnv = process.env): NodeHandler {
  const getState = createLazyApp(env);
  return async (req, res) => {
    const state = getState();
    if (!state.app) {
      rejectWithServerError(res);
      return;
    }
    try {
      await state.app.handleMcpRequest(req, res);
    } catch (error) {
      console.error(
        `[mcp-remote] Error no controlado: ${error instanceof Error ? error.message : String(error)}`,
      );
      rejectWithServerError(res);
    }
  };
}

export function createVercelMetadataHandler(env: NodeJS.ProcessEnv = process.env): NodeHandler {
  const getState = createLazyApp(env);
  return async (req, res) => {
    const state = getState();
    if (!state.app) {
      rejectWithServerError(res);
      return;
    }
    try {
      await state.app.handleMetadataRequest(req, res);
    } catch (error) {
      console.error(
        `[mcp-remote] Error no controlado: ${error instanceof Error ? error.message : String(error)}`,
      );
      rejectWithServerError(res);
    }
  };
}
