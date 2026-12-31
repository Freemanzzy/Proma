/**
 * ClearContextButton - 清除上下文按钮
 *
 * 移植自 proma-frontend 的 chat-view/clear-context-button.tsx。
 */

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { inputToolbarButtonClass } from '@/components/ai-elements/input-toolbar-styles'
import { Eraser } from 'lucide-react'
import type { ComponentProps } from 'react'

export interface ClearContextButtonProps
  extends Omit<ComponentProps<typeof Button>, 'onClick'> {
  /** 点击回调 */
  onClick?: () => void
}

export function ClearContextButton({
  onClick,
  className,
  ...props
}: ClearContextButtonProps): React.ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(inputToolbarButtonClass, className)}
          onClick={onClick}
          aria-label="清除上下文"
          {...props}
        >
          <Eraser className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p>清除上下文</p>
      </TooltipContent>
    </Tooltip>
  )
}
