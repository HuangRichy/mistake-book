import { createContext, useContext, type ReactNode } from 'react';

const TabActiveContext = createContext<boolean>(true);

/**
 * 标记常驻挂载的一级主 Tab 当前是否处于前台可见状态。
 * 位于非激活主 Tab 内的原生顶栏、悬浮栏、底栏隐藏锁、滚动锁与返回键拦截会自动退让，
 * 避免后台预热/保活的 Tab 干扰当前可见页面。
 */
export function TabActiveProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <TabActiveContext.Provider value={active}>
      {children}
    </TabActiveContext.Provider>
  );
}

export function useIsTabActive(): boolean {
  return useContext(TabActiveContext);
}
