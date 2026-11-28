import { memo } from 'react'
import PropTypes from 'prop-types'
import ReactMarkdown from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import { rehypeSanitize, remarkHtmlOnly } from './rehypeSanitize'
import './Markdown.css'

export const MemoizedReactMarkdown = memo(
    ({ children, rehypePlugins, ...props }) => (
        <div className='react-markdown'>
            <ReactMarkdown {...props} rehypePlugins={[...(rehypePlugins || []), rehypeSanitize]}>
                {children}
            </ReactMarkdown>
        </div>
    ),
    (prevProps, nextProps) => prevProps.children === nextProps.children
)

MemoizedReactMarkdown.displayName = 'MemoizedReactMarkdown'

MemoizedReactMarkdown.propTypes = {
    children: PropTypes.any,
    rehypePlugins: PropTypes.array
}

export const SanitizedHtml = memo(
    ({ html }) => (
        <MemoizedReactMarkdown remarkPlugins={[remarkHtmlOnly]} rehypePlugins={[rehypeRaw]}>
            {typeof html === 'string' ? html : String(html ?? '')}
        </MemoizedReactMarkdown>
    ),
    (prevProps, nextProps) => prevProps.html === nextProps.html
)

SanitizedHtml.displayName = 'SanitizedHtml'

SanitizedHtml.propTypes = {
    html: PropTypes.any
}
