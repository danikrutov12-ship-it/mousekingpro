import type { FileChange, Message } from './types'

/** Все файлы, которые изменил шаг агента: одна правка или команда, затронувшая несколько файлов. */
export const changesOf = (m: Message): FileChange[] => [...(m._change ? [m._change] : []), ...(m._changes || [])]
