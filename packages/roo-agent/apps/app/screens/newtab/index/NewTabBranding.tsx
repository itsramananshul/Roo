import { motion } from 'motion/react'
import type { FC } from 'react'
import ProductLogoSvg from '@/assets/roo_logo.png'

export const NewTabBranding: FC = () => {
  return (
    <div className="space-y-4 text-center">
      <div className="mb-2 flex items-center justify-center gap-3">
        <motion.div
          layoutId="new-tab-branding"
          transition={{
            type: 'keyframes',
            damping: 20,
            stiffness: 300,
          }}
          className="flex h-20 w-20 items-center justify-center rounded-xl bg-transparent"
        >
          <img
            src={ProductLogoSvg}
            alt="Roo"
            className="h-full w-full object-contain dark:drop-shadow-[0_0_1.5px_rgba(255,255,255,0.75)]"
          />
        </motion.div>
      </div>
    </div>
  )
}
