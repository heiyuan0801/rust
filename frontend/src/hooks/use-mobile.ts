// 职责: 监听 768px 视口断点以判断当前是否处于移动端布局，供侧栏与响应式列表复用。
// 关联文件:
//   frontend/src/components/ui/sidebar.tsx
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/pages/groups-page.tsx
//   frontend/src/pages/keys-page.tsx
//   frontend/src/pages/logs-page.tsx

import * as React from "react"

const MOBILE_BREAKPOINT = 768

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    }
    mql.addEventListener("change", onChange)
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return !!isMobile
}
