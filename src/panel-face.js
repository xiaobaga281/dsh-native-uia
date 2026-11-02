/**
 * 御屏裸包名行的宿主半边（面板 face）：什么都不注册。
 *
 * 一个包两行组件（与灵犀同构）：
 *   · 裸名行（本入口）= 卡片 + 会话面板 —— client-modules 只从已挂载 loader 条目上发现
 *     `dsh.client`，且强制一包一个 client 源，所以面板必须挂这一行；它的存在就是页签开关。
 *   · /desktop 行（src/index.js）= 桌面操控工具，可单独关。
 */
export const name = 'dsh-native-uia';
export const inject = [];

export function apply() {
  console.log('[dsh-native-uia] 面板行已挂载（页签由 client/client.js 注册，数据来自本机控制页服务）');
}
