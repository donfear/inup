import type {
  AuditProgress,
  PackageLoadProgress,
  PackageManagerInfo,
  PackageSelectionState,
  PackageUpgradeChoice,
} from '../../../shared/types'
import type { InfoModalTab, ModalRenderResult } from '../modal'
import * as Modal from '../modal'
import * as Confirmation from './confirmation'
import type { PackageListRenderOptions } from './package-list'
import * as PackageList from './package-list'

/**
 * Main UI renderer class that composes all rendering parts
 */
export class UIRenderer {
  renderInterface(
    states: PackageSelectionState[],
    currentRow: number,
    scrollOffset: number,
    maxVisibleItems: number,
    activeFilterLabel?: string,
    packageManager?: PackageManagerInfo,
    filterMode?: boolean,
    filterQuery?: string,
    totalPackagesBeforeFilter?: number,
    terminalWidth: number = 80,
    loadingProgress?: PackageLoadProgress,
    auditProgress?: AuditProgress,
    options?: PackageListRenderOptions,
    notice?: string | null
  ): string[] {
    return PackageList.renderInterface(
      states,
      currentRow,
      scrollOffset,
      maxVisibleItems,
      activeFilterLabel,
      packageManager,
      filterMode,
      filterQuery,
      totalPackagesBeforeFilter,
      terminalWidth,
      loadingProgress,
      auditProgress,
      options,
      notice
    )
  }

  renderConfirmation(
    choices: PackageUpgradeChoice[],
    options?: Confirmation.ConfirmationOptions
  ): string {
    return Confirmation.renderConfirmation(choices, options)
  }

  renderPackageInfoLoading(
    state: PackageSelectionState,
    terminalWidth: number = 80,
    terminalHeight: number = 24
  ): ModalRenderResult {
    return Modal.renderPackageInfoLoading(state, terminalWidth, terminalHeight)
  }

  renderPackageInfoModal(
    state: PackageSelectionState,
    terminalWidth: number = 80,
    terminalHeight: number = 24,
    scrollOffset: number = 0,
    activeTab: InfoModalTab = 'info'
  ): ModalRenderResult {
    return Modal.renderPackageInfoModal(
      state,
      terminalWidth,
      terminalHeight,
      scrollOffset,
      activeTab
    )
  }

  renderThemeSelectorModal(
    currentTheme: string,
    previewTheme: string,
    terminalWidth: number = 80,
    terminalHeight: number = 24
  ): string[] {
    return Modal.renderThemeSelectorModal(currentTheme, previewTheme, terminalWidth, terminalHeight)
  }
}

export * from './confirmation'
// Re-export all functions for direct use if needed
export * from './package-list'
