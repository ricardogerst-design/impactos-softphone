	/* ImpactOS: o Windows nao aceita < > : " / \ | ? * ; = em nome de
	 * arquivo, e o nome vem com as URIs SIP (sip:..., =>). Troca por _. */
	{
		char *p = filename + str_len(file_path) + 1;
		for (; *p; ++p) {
			switch (*p) {
			case '<': case '>': case ':': case '"': case '/':
			case '\\': case '|': case '?': case '*': case ';':
			case '=':
				*p = '_';
				break;
			default:
				break;
			}
		}
	}
