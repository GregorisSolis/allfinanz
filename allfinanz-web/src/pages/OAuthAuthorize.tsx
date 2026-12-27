import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { API, clearAuthToken, getAuthToken } from '../services/api'
import { useUser } from '../contexts/UserContext'
import logo from '../assets/logo.png'

interface AuthorizationRequestInfo {
	request_id: string
	client_id: string
	client_name: string
	scopes: string[]
	redirect_uri: string
	redirect_host: string
	resource: string
	expires_at?: string
}

interface OAuthErrorShape {
	isAxiosError?: boolean
	message?: string
	response?: {
		status?: number
		data?: unknown
	}
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
	'allfinanz:read': 'Consultar perfil, transações, cartões e relatórios financeiros',
	'allfinanz:write': 'Criar, editar e excluir transações, cartões e fechamentos de ciclo',
}

function getApiError(error: unknown): { status?: number; message: string } {
	if (error && typeof error === 'object' && 'isAxiosError' in error) {
		const axiosError = error as OAuthErrorShape
		const data = axiosError.response?.data
		const apiMessage =
			data && typeof data === 'object' && 'error_description' in data
				? String((data as { error_description?: unknown }).error_description || '')
				: data && typeof data === 'object' && 'message' in data
					? String((data as { message?: unknown }).message || '')
					: typeof data === 'string'
						? data
						: ''

		return {
			status: axiosError.response?.status,
			message: apiMessage || axiosError.message || 'Não foi possível concluir a solicitação.',
		}
	}

	return {
		message: error instanceof Error ? error.message : 'Não foi possível concluir a solicitação.',
	}
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value)
		return url.protocol === 'https:' || url.protocol === 'http:'
	} catch {
		return false
	}
}

export function OAuthAuthorize() {
	const { isAuthenticated, isLoadingUser } = useUser()
	const navigate = useNavigate()
	const location = useLocation()
	const [searchParams] = useSearchParams()
	const requestId = searchParams.get('request_id')

	const [requestInfo, setRequestInfo] = useState<AuthorizationRequestInfo | null>(null)
	const [loading, setLoading] = useState(true)
	const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null)
	const [error, setError] = useState('')

	const nextPath = `${location.pathname}${location.search}`
	const loginUrl = `/login?next=${encodeURIComponent(nextPath)}`

	useEffect(() => {
		document.title = 'Allfinanz | Autorizar acesso'
	}, [])

	useEffect(() => {
		if (isLoadingUser) return

		if (!isAuthenticated || !getAuthToken()) {
			navigate(loginUrl, { replace: true })
			return
		}

		if (!requestId) {
			setLoading(false)
			setError('Solicitação de autorização inválida: request_id ausente.')
			return
		}

		let cancelled = false
		setLoading(true)
		setError('')

		API.get<AuthorizationRequestInfo>(`/oauth/authorize/request/${encodeURIComponent(requestId)}`, { withCredentials: false })
			.then(response => {
				if (!cancelled) setRequestInfo(response.data)
			})
			.catch(err => {
				if (cancelled) return
				const parsed = getApiError(err)
				if (parsed.status === 401) {
					clearAuthToken()
					navigate(loginUrl, { replace: true })
					return
				}
				setError(parsed.message)
			})
			.finally(() => {
				if (!cancelled) setLoading(false)
			})

		return () => {
			cancelled = true
		}
	}, [isAuthenticated, isLoadingUser, navigate, requestId, loginUrl])

	async function decide(decision: 'approve' | 'deny') {
		if (!requestId || submitting) return

		setSubmitting(decision)
		setError('')

		try {
			const response = await API.post<{ redirect_url?: string }>(
				'/oauth/authorize/decision',
				{ request_id: requestId, decision },
				{ withCredentials: false }
			)

			const redirectUrl = response.data?.redirect_url
			if (typeof redirectUrl !== 'string' || !isHttpUrl(redirectUrl)) {
				setError('O servidor retornou um redirecionamento inválido.')
				setSubmitting(null)
				return
			}

			window.location.assign(redirectUrl)
		} catch (err) {
			const parsed = getApiError(err)
			if (parsed.status === 401) {
				clearAuthToken()
				navigate(loginUrl, { replace: true })
				return
			}
			setError(parsed.message)
			setSubmitting(null)
		}
	}

	return (
		<div className="relative flex min-h-[100dvh] items-center justify-center overflow-y-auto bg-[#070d18] px-4 py-8 text-slate-100 sm:px-6">
			<div className="pointer-events-none absolute -left-40 -top-48 h-[30rem] w-[30rem] rounded-full bg-blue-600/20 blur-[120px]" />
			<div className="pointer-events-none absolute -bottom-56 right-[8%] h-[34rem] w-[34rem] rounded-full bg-sky-500/10 blur-[140px]" />

			<div className="relative z-10 w-full max-w-md overflow-hidden rounded-[2rem] border border-white/10 bg-[#0b1320]/95 p-6 text-slate-100 shadow-[0_32px_100px_-38px_rgba(0,0,0,0.95)] backdrop-blur-xl sm:p-9">
				<div className="mb-7 flex flex-col items-center justify-center gap-3 text-center">
					<div className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-2xl bg-white p-1 shadow-[0_8px_30px_-10px_rgba(56,189,248,0.45)]">
						<img src={logo} alt="Allfinanz" className="h-full w-full object-contain" />
					</div>
					<div>
						<h1 className="text-2xl font-semibold tracking-tight text-white">Autorizar acesso</h1>
						<p className="mt-1 text-sm text-slate-400">Você está conectando um aplicativo à sua conta Allfinanz</p>
					</div>
				</div>

				{loading ? (
					<div className="flex flex-col items-center justify-center gap-4 py-10 text-center">
						<div className="h-10 w-10 animate-spin rounded-full border-4 border-sky-500 border-t-transparent" />
						<p className="text-sm text-slate-400">Carregando solicitação...</p>
					</div>
				) : !requestInfo ? (
					<div className="space-y-5">
						<div role="alert" className="rounded-2xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">
							{error || 'Não foi possível carregar a solicitação de autorização.'}
						</div>
						<button
							type="button"
							onClick={() => navigate('/dashboard')}
							className="h-12 w-full rounded-2xl border border-white/10 bg-white/[0.04] px-5 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08]"
						>
							Voltar ao Allfinanz
						</button>
					</div>
				) : (
					<div className="space-y-5">
						<div className="rounded-2xl border border-white/10 bg-white/[0.035] p-4">
							<p className="text-xs font-medium uppercase tracking-wide text-slate-500">Aplicativo</p>
							<p className="mt-1 break-words text-base font-semibold text-white">{requestInfo.client_name}</p>
							{requestInfo.redirect_host ? (
								<p className="mt-2 break-words text-sm text-slate-400">
									Redirecionamento para <span className="font-medium text-slate-200">{requestInfo.redirect_host}</span>
								</p>
							) : null}
						</div>

						<div>
							<p className="mb-3 text-sm font-medium text-slate-300">Este aplicativo poderá:</p>
							<ul className="space-y-2">
								{(requestInfo.scopes || []).map(scope => (
									<li key={scope} className="flex items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2.5 text-sm text-slate-300">
										<span className="mt-0.5 text-sky-400" aria-hidden="true">✓</span>
										<span>
											{SCOPE_DESCRIPTIONS[scope] || `Acesso ${scope}`}
										</span>
									</li>
								))}
							</ul>
						</div>

						<div className="rounded-2xl border border-amber-400/20 bg-amber-400/[0.06] p-4 text-xs leading-relaxed text-amber-100/80">
							Autorize apenas se você reconhece este aplicativo e iniciou a conexão. Você poderá revogar o acesso depois.
						</div>

						{error ? (
							<div role="alert" className="rounded-2xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">
								{error}
							</div>
						) : null}

						<div className="flex flex-col-reverse gap-3 pt-1 sm:flex-row">
							<button
								type="button"
								disabled={Boolean(submitting)}
								onClick={() => decide('deny')}
								className="h-12 flex-1 rounded-2xl border border-white/10 bg-transparent px-5 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-60"
							>
								{submitting === 'deny' ? 'Cancelando...' : 'Cancelar'}
							</button>
							<button
								type="button"
								disabled={Boolean(submitting)}
								onClick={() => decide('approve')}
								className="h-12 flex-1 rounded-2xl border border-sky-300/30 bg-sky-500 px-5 text-sm font-semibold text-white shadow-[0_10px_30px_-12px_rgba(14,165,233,0.7)] transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
							>
								{submitting === 'approve' ? 'Autorizando...' : 'Autorizar'}
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	)
}
