/**
 * 只读查看器的稳定标识：标签页 id、页面 kind 与旧导出名保持一致。
 *
 * 单独一处的事实来源：工作流活动的行尾快捷按钮与查看器注册都引用同一组常量，
 * 避免 `openTab` 对着一个拼错的 kind 打开空白页。
 */
export const VIEWER_TAB_ID = "ralphflow-viewer";
export const VIEWER_KIND = "ralphflow-viewer";
