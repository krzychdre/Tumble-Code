import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogHeader, Button } from "@/components/ui"
import RooHero from "../welcome/RooHero"
import { ArrowRight, CircleDollarSign, FileStack, Router } from "lucide-react"
import { DialogTitle } from "@radix-ui/react-dialog"

interface CloudUpsellDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	onConnect: () => void
}

// Reusable method to render cloud benefits content
export const renderCloudBenefitsContent = (t: any, options?: { compact?: boolean; hideHeader?: boolean }) => {
	const compact = options?.compact ?? false
	return (
		<div className="text-left cursor-default">
			{!options?.hideHeader && (
				<div className={compact ? "w-11" : "w-15"}>
					<RooHero />
				</div>
			)}
			{!options?.hideHeader && (
				<h1 className={compact ? "text-lg font-bold text-vscode-foreground my-0" : "text-xl font-bold text-vscode-foreground"}>
					{t("cloud:cloudBenefitsTitle")}
				</h1>
			)}
			<div className={compact ? "text-sm" : "text-lg"}>
				<ul className={compact ? "text-vscode-descriptionForeground space-y-2 my-4 pl-0 list-none" : "text-vscode-descriptionForeground space-y-2 my-8"}>
					<li className="flex items-start gap-2">
						<Router className={compact ? "size-4 mt-0.5 shrink-0" : "size-4 mt-1 shrink-0"} />
						{t("cloud:cloudBenefitWalkaway")}
					</li>
					<li className="flex items-start gap-2">
						<CircleDollarSign className={compact ? "size-4 mt-0.5 shrink-0" : "size-4 mt-1 shrink-0"} />
						{t("cloud:cloudBenefitMetrics")}
					</li>
					<li className="flex items-start gap-2">
						<FileStack className={compact ? "size-4 mt-0.5 shrink-0" : "size-4 mt-1 shrink-0"} />
						{t("cloud:cloudBenefitHistory")}
					</li>
				</ul>
			</div>
		</div>
	)
}

export const CloudUpsellDialog = ({ open, onOpenChange, onConnect }: CloudUpsellDialogProps) => {
	const { t } = useTranslation()

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-sm">
				<DialogHeader>
					<div className="w-15">
						<RooHero />
					</div>
					<DialogTitle className="text-xl font-bold text-vscode-foreground">
						{t("cloud:cloudBenefitsTitle")}
					</DialogTitle>
				</DialogHeader>

				<div className="text-left space-y-6">
					{renderCloudBenefitsContent(t, { hideHeader: true, compact: false })}

					<div className="flex flex-col gap-4">
						<Button variant="primary" onClick={onConnect} className="w-full">
							{t("cloud:connect")}
							<ArrowRight />
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	)
}
