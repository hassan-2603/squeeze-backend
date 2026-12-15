import { LogLevel } from '@prisma/client';
import { prisma } from '../../db/prisma.js';

export interface LogEntryPayload {
  id: string;
  level: LogLevel;
  category: string;
  message: string;
  metadata?: unknown;
  createdAt: string;
}

type LogListener = (entry: LogEntryPayload) => void;

class ExecutionLogger {
  private listeners = new Set<LogListener>();

  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async log(
    level: LogLevel,
    category: string,
    message: string,
    metadata?: Record<string, unknown>
  ): Promise<LogEntryPayload> {
    let payload: LogEntryPayload;
    try {
      const row = await prisma.executionLog.create({
        data: {
          level,
          category,
          message,
          metadata: metadata ? (metadata as object) : undefined,
        },
      });
      payload = {
        id: row.id,
        level: row.level,
        category: row.category,
        message: row.message,
        metadata: row.metadata ?? undefined,
        createdAt: row.createdAt.toISOString(),
      };
    } catch {
      payload = {
        id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        level,
        category,
        message,
        metadata,
        createdAt: new Date().toISOString(),
      };
    }

    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore downstream listener errors
      }
    }
    return payload;
  }

  info(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('INFO', category, message, metadata);
  }
  warn(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('WARN', category, message, metadata);
  }
  error(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('ERROR', category, message, metadata);
  }
  order(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('ORDER', category, message, metadata);
  }
  risk(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('RISK', category, message, metadata);
  }
  strategy(category: string, message: string, metadata?: Record<string, unknown>) {
    return this.log('STRATEGY', category, message, metadata);
  }
}

export const executionLogger = new ExecutionLogger();
